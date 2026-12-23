import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from "fs";
import { isAbsolute, join, relative, sep } from "path";
import { randomUUID } from "crypto";
import { z } from "zod";
import { hashManifest, hashPlan } from "../core/approval";
import { runtimeHost } from "./crossEnv";
import { runCrossProcess } from "./crossProcess";
import { materializeReviewers, reviewersOf, reviewerState, reviewResultProblems, type ReviewerRun } from "./crossRecord";
import { planPaths, treeHashNow } from "./evidence";
import { requireValidatable } from "./commands";
import { crossRequired, loadReview, mutateReview, REVIEW_BLOCK, type ReviewLog, type ReviewRound } from "./review";
import { stripBlock } from "./blocks";
import { storeDir } from "./plugins/store";
import { grantScope, LIMITS, limitOf } from "./retryPolicy";
import { captureReviewInput, workerHash } from "./reviewWorkerInput";
import { pendingReviewContext, workerInputsCurrent, type ReviewWorkerRecord, type WorkerDelivery, type WorkerResult } from "./reviewWorkerState";
import { loadWork, type Work } from "./work";

const ConfigSchema = z.strictObject({
  schema: z.literal("code-agent.agent-review"), schemaVersion: z.literal(1),
  cli: z.string().refine(isAbsolute).refine(path => /\.(?:mjs|cjs|js)$/i.test(path)),
  host: z.strictObject({
    schema: z.literal("agent-worker.host"), schemaVersion: z.literal(1), kind: z.enum(["codex", "claude"]),
    executable: z.string().refine(isAbsolute).refine(path => !/\.(?:cmd|bat|ps1|sh)$/i.test(path)),
    model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/),
    timeoutMs: z.number().int().min(10).max(600000),
    maxPromptBytes: z.number().int().min(1024).max(1024 * 1024),
    maxOutputBytes: z.number().int().min(1024).max(4 * 1024 * 1024),
  }),
});
type Config = z.infer<typeof ConfigSchema>;
// 개인 설정에만 두며 모델 명령이나 프로젝트 파일에서 추가 경로를 받지 않는다.
function supplementalFiles(repo: string, round: ReviewRound) {
  const previous = [...(round.reviewers ?? [])].reverse().find(run => run.worker?.status === "needs-context")?.worker;
  if (!previous) return [];
  const dispatchId = z.uuid().parse(previous.dispatchId);
  const file = join(storeDir(), "review-context-" + dispatchId + ".json");
  if (!existsSync(file)) return [];
  const stat = lstatSync(file), delta = relative(realpathSync(repo), realpathSync(file));
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 65536 ||
      (!isAbsolute(delta) && delta !== ".." && !delta.startsWith(".." + sep))) throw new Error("추가 근거 설정은 프로젝트 밖 일반 파일이어야 합니다.");
  const settings = z.strictObject({ projectId: z.literal(previous.request.projectId),
    files: z.array(z.strictObject({ questionId: z.string().min(1).max(200), path: z.string().min(1).max(1024),
      reason: z.string().trim().min(1).max(1024) })).min(1).max(32) }).parse(JSON.parse(readFileSync(file, "utf8")));
  return settings.files.map(entry => ({ ...entry, dispatchId }));
}
function configFor(repo: string): Config {
  const path = join(storeDir(), "agent-review.json");
  if (!existsSync(path)) throw new Error("~/.code-agent/agent-review.json에 외부 리뷰 CLI와 호스트·모델을 먼저 설정하세요. doc/review-worker.md 참조.");
  const config = ConfigSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  for (const candidate of [path, config.cli, config.host.executable]) {
    const stat = lstatSync(candidate), delta = relative(realpathSync(repo), realpathSync(candidate));
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
        (!isAbsolute(delta) && delta !== ".." && !delta.startsWith(".." + sep))) {
      throw new Error("리뷰 설정·실행 파일은 프로젝트 밖의 일반 파일이어야 합니다.");
    }
  }
  return config;
}
function call(config: Config, command: string, paths: string[], cwd: string): Record<string, any> {
  const result = runCrossProcess(process.execPath, [config.cli, command, ...paths], cwd, process.env,
    command === "execute" ? config.host.timeoutMs + 45000 : 30000);
  if (result.error || result.status !== 0 || Buffer.byteLength(result.stdout) > 8 * 1024 * 1024) {
    let code = result.error?.code ?? "worker-failed";
    try { code = String(JSON.parse(result.stdout).code ?? code); } catch { /* 원문을 오류에 싣지 않는다 */ }
    throw new Error("외부 리뷰 실행 실패: " + code.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 100));
  }
  const value = JSON.parse(result.stdout);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("외부 리뷰 응답 형식이 잘못됐습니다.");
  return value;
}
function currentRound(work: Work, log: ReviewLog | undefined): ReviewRound {
  const round = log?.rounds.at(-1);
  if (!round || round.treeHash !== treeHashNow(work) || round.planHash !== hashPlan(work.plan!) ||
      round.manifestHash !== hashManifest(work.manifest) || round.baseCommit !== work.active.baseCommit) {
    throw new Error("현재 입력의 리뷰 회차가 필요합니다 — code-agent review로 여세요.");
  }
  return round;
}
function currentRun(log: ReviewLog | undefined, dispatchId: string): ReviewerRun {
  const run = log?.rounds.at(-1)?.reviewers?.find(run => run.worker?.dispatchId === dispatchId);
  if (!run?.worker) throw new Error("현재 회차에 속한 외부 리뷰 배정이 아닙니다.");
  return run;
}
const jsonFile = (root: string, name: string, value: unknown) => {
  const path = join(root, name + ".json");
  writeFileSync(path, JSON.stringify(value) + "\n", { flag: "wx" });
  return path;
};
function section(text: string, body: string): string {
  const stripped = stripBlock(text, REVIEW_BLOCK);
  const replaced = stripped.replace(/(^## 지적[^\S\n]*\n)[\s\S]*?(?=^## |$(?![\s\S]))/m, (_, heading: string) => heading + "\n" + body + "\n\n");
  return /^## 지적\s*$/m.test(stripped) ? replaced : stripped.trimEnd() + "\n\n## 지적\n\n" + body + "\n";
}
function table(result: WorkerResult, record: ReviewWorkerRecord, planned: string[]): string {
  if (!result.findings.length) return "- 없음";
  const cell = (text: string) => text.replace(/[\r\n|\x60<>]/g, " ").replace(/\s+/g, " ").trim();
  const rows = result.findings.map((finding, index) => {
    const candidates = finding.artifactIds.map(id => record.artifactPaths[id]).filter(Boolean);
    const path = candidates.find(path => planned.includes(path)) ?? candidates[0];
    if (!path || cell(path) !== path || /:\d+$/.test(path)) throw new Error("리뷰 지적 경로를 기존 표에 안전하게 옮길 수 없습니다.");
    return "| F" + (index + 1) + " | " + path + " | " + (planned.includes(path) ? "계획 안" : "계획 밖") +
      " | 열림 | " + cell("[" + finding.severity + "] " + finding.description) + " |";
  });
  const body = ["| ID | 파일 | 범위 | 상태 | 지적 |", "|---|---|---|---|---|", ...rows].join("\n");
  if (reviewResultProblems(body, planned, /^F\d+$/).length) throw new Error("외부 지적을 기존 리뷰 형식으로 변환할 수 없습니다.");
  return body;
}

/** 모델이 입력 경로·실행 명령·결과 파일을 지정하는 수신 API는 열지 않는다. */
export function runReviewWorker(repoRoot: string): string {
  let work = requireValidatable(repoRoot, "review");
  const config = configFor(repoRoot);
  if (crossRequired(repoRoot) && runtimeHost() !== config.host.kind) throw new Error("교차 검증 프로젝트의 외부 독립 리뷰는 현재 메인 호스트와 같은 kind로 실행하세요. 다음 교차 리뷰가 다른 호스트를 검토합니다.");
  const opened = currentRound(work, loadReview(repoRoot, work.active.id, work.active.target));
  const dispatchId = randomUUID();
  const supplements = supplementalFiles(repoRoot, opened);
  const captured = captureReviewInput(work, opened, dispatchId, reviewersOf(opened).length + 1, supplements);
  const directory = join(repoRoot, captured.directory);
  const requestPath = jsonFile(directory, "request", captured.request);
  const policyPath = jsonFile(directory, "policy", captured.policy);
  const hostPath = jsonFile(directory, "host", config.host);
  const prepared = call(config, "prepare-dispatch", [requestPath, policyPath], directory);
  if (typeof prepared.promptBytes === "number" && prepared.promptBytes > config.host.maxPromptBytes) {
    throw new Error(`리뷰 입력 한도 초과 (${prepared.promptBytes}/${config.host.maxPromptBytes}바이트) — 지침과 실행 기록을 포함한 크기입니다.`);
  }
  const record: ReviewWorkerRecord = { ...captured, schemaVersion: 1, dispatchId, status: "running",
    configHash: workerHash(config), delivery: prepared.delivery as WorkerDelivery };
  if (record.delivery?.status !== "pending" || record.delivery.identity.inputHash !== workerHash(record.request)) throw new Error("외부 리뷰 배정 응답이 요청과 다릅니다.");
  mutateReview(repoRoot, work.active.id, work.active.target, log => {
    work = requireValidatable(repoRoot, "review");
    const round = currentRound(work, log);
    if (workerHash(supplementalFiles(repoRoot, round)) !== workerHash(supplements)) throw new Error("배정 전 추가 근거 설정이 바뀌었습니다.");
    if (round.round !== opened.round || round.at !== opened.at || !workerInputsCurrent(work, record)) throw new Error("배정 전에 리뷰 입력이 바뀌었습니다.");
    if (reviewersOf(round).length + 1 !== record.request.binding.attempt) throw new Error("배정 준비 중 리뷰 시도가 바뀌었습니다.");
    const state = reviewerState(round, planPaths(work));
    if (state.effective || state.running) throw new Error("완료되거나 실행 중인 독립 리뷰가 있습니다.");
    if (round.reviewers?.some(run => run.worker?.status === "needs-context" && run.worker.sourceHash === record.sourceHash)) {
      throw new Error("추가 근거 요청에 맞게 입력을 먼저 보완하세요.");
    }
    const limit = limitOf("reviewerRuns", LIMITS.reviewerRuns, log!.grants ?? [], grantScope({ file: "review", key: "reviewerRuns", round: round.round }));
    if (state.runs >= limit) throw new Error("리뷰어 호출 한도를 모두 썼습니다 — 사람 판단으로 reviewerRuns 추가가 필요합니다.");
    materializeReviewers(round, planPaths(work)).push({ sessionId: "dispatch:" + dispatchId, agentId: "agent-review:" + dispatchId,
      startedAt: new Date().toISOString(), host: config.host.kind, worker: record });
    return { log, value: undefined };
  });
  try {
    const response = call(config, "execute", [requestPath, policyPath, hostPath], directory);
    const { status: _status, validation: _validation, ...envelope } = response;
    const outputPath = jsonFile(directory, "execution", envelope);
    const current = currentRun(loadReview(repoRoot, work.active.id, work.active.target), dispatchId).worker!;
    const statePath = jsonFile(directory, "delivery", current.delivery);
    const proposal = call(config, "prepare-execution-acceptance", [requestPath, outputPath, statePath, policyPath], directory);
    let body = "";
    mutateReview(repoRoot, work.active.id, work.active.target, log => {
      const fresh = requireValidatable(repoRoot, "review");
      const round = currentRound(fresh, log);
      if (workerHash(supplementalFiles(repoRoot, round)) !== workerHash(supplements)) throw new Error("수신 전 추가 근거 설정이 바뀌었습니다.");
      const run = currentRun(log, dispatchId), worker = run.worker!;
      if (fresh.active.id !== work.active.id || fresh.active.target !== work.active.target || round.at !== opened.at ||
          run.ignored || run.failure || worker.status !== "running" || worker.delivery.revision !== proposal.expectedRevision ||
          workerHash(worker.delivery) !== proposal.expectedStateHash) throw new Error("취소·중복·교체되거나 이미 수신한 외부 리뷰입니다.");
      if (workerHash(configFor(repoRoot)) !== worker.configHash || !workerInputsCurrent(fresh, worker)) throw new Error("리뷰 실행 중 입력 또는 실행 설정이 바뀌었습니다.");
      const execution = envelope.execution as { host?: string; requestedModel?: string } | null;
      if (envelope.modelCalled && (execution?.host !== config.host.kind || execution?.requestedModel !== config.host.model)) throw new Error("실행 기록이 배정한 호스트·모델과 다릅니다.");
      const result = proposal.result as WorkerResult;
      const assessment = z.object({
        questions: z.array(z.object({ id: z.string(), criterionIds: z.array(z.string()) })),
        findings: z.array(z.object({ id: z.string(), criterionIds: z.array(z.string()), evidence: z.array(z.object({
          artifactId: z.string(), startLine: z.number().optional(), endLine: z.number().optional(), checkId: z.string().optional(),
        })) })),
      }).parse(envelope.assessment);
      if (proposal.envelopeHash !== workerHash(envelope) ||
          proposal.nextState?.receipt?.resultHash !== proposal.envelopeHash ||
          proposal.nextState?.receipt?.resultId !== result.resultId ||
          proposal.nextState?.identity?.inputHash !== workerHash(worker.request) ||
          proposal.nextState?.status !== "accepted") throw new Error("외부 리뷰 수신 영수증이 봉투와 다릅니다.");
      body = table(result, worker, planPaths(fresh));
      worker.references = { questions: assessment.questions, findings: assessment.findings.map(({ evidence, ...finding }, index) => ({
        ...finding, reviewId: "F" + (index + 1), locations: evidence.map(({ artifactId, ...location }) => {
          const path = artifactId === "review-context" ? worker.directory + "/inputs/review-context.txt" : worker.artifactPaths[artifactId];
          if (!path) throw new Error("인용 근거의 원본 위치를 찾을 수 없습니다.");
          return { artifactId, path, ...location };
        }),
      })) };
      worker.delivery = proposal.nextState; worker.envelopeHash = proposal.envelopeHash;
      worker.result = result; worker.execution = envelope.execution;
      worker.status = result.status === "needs-context" ? "needs-context" : "accepted";
      run.completedAt = new Date().toISOString();
      if (worker.status === "needs-context") run.failure = { class: "hook-failure", at: run.completedAt, detail: "외부 리뷰의 추가 근거 요청" };
      else run.result = body;
      return { log, value: undefined };
    }, { skeleton: true, document: text => section(text, body) });
    return reviewWorkerStatus(repoRoot);
  } catch (error) {
    mutateReview(repoRoot, work.active.id, work.active.target, log => {
      const run = log?.rounds.flatMap(round => round.reviewers ?? []).find(run => run.worker?.dispatchId === dispatchId);
      if (!run?.worker || run.worker.status !== "running") return { value: undefined };
      run.worker.status = "failed"; run.worker.error = (error instanceof Error ? error.message : "worker-failed").slice(0, 300);
      run.worker.delivery = { ...run.worker.delivery, status: "superseded", revision: run.worker.delivery.revision + 1, receipt: null };
      run.failure = { class: "hook-failure", at: new Date().toISOString(), detail: run.worker.error };
      return { log, value: undefined };
    });
    throw error;
  }
}
export function reviewWorkerStatus(repoRoot: string): string {
  const work = loadWork(repoRoot);
  if (!work) return "진행 중인 작업이 없습니다.";
  const round = loadReview(repoRoot, work.active.id, work.active.target)?.rounds.at(-1);
  const record = [...(round?.reviewers ?? [])].reverse().find(run => run.worker)?.worker;
  const pending = round && pendingReviewContext(round);
  return record ? JSON.stringify({ dispatchId: record.dispatchId, projectId: record.request.projectId,
    status: record.status, result: record.result, references: record.references, error: record.error,
    ...(pending ? {
      supplementalFile: "review-context-" + pending.dispatchId + ".json",
      pendingContext: { dispatchId: pending.dispatchId, projectId: pending.request.projectId,
        questions: pending.result?.questions, criteria: pending.references?.questions },
      guidance: record.status === "running" ? "추가 근거를 검토하고 있습니다. 현재 배정의 종료를 확인하세요."
        : "사용자가 pendingContext의 질문 ID에 맞춰 개인 설정 폴더의 supplementalFile에 Git 추적 파일을 지정한 뒤 code-agent review worker 로 재검토하세요.",
    } : {}) }, null, 2) : "외부 리뷰 배정이 없습니다.";
}
export function settleReviewWorker(repoRoot: string, action: "cancel" | "recover", dispatchId: string): string {
  const work = loadWork(repoRoot);
  if (!work) throw new Error("진행 중인 작업이 없습니다.");
  let body = "";
  return mutateReview(repoRoot, work.active.id, work.active.target, log => {
    const run = currentRun(log, dispatchId), worker = run.worker!;
    if (action === "cancel") {
      if (worker.status !== "running") throw new Error("실행 중인 배정만 취소할 수 있습니다.");
      worker.status = "cancelled";
      worker.delivery = { ...worker.delivery, status: "cancelled", revision: worker.delivery.revision + 1, receipt: null };
      run.failure = { class: "hook-failure", at: new Date().toISOString(), detail: "호출자가 외부 리뷰 수신을 취소했습니다." };
    } else {
      if (!["accepted", "needs-context"].includes(worker.status) || !worker.result || worker.delivery.receipt?.resultHash !== worker.envelopeHash) throw new Error("수신이 끝난 외부 리뷰만 문서로 복원할 수 있습니다.");
      body = table(worker.result, worker, planPaths(work));
      if (worker.status === "accepted" && body !== run.result) throw new Error("저장된 지적과 파생 표가 다릅니다.");
    }
    return { log, value: action === "cancel" ? "외부 리뷰 수신을 취소했습니다. 늦은 응답은 반영하지 않습니다." : "수신 기록에서 리뷰 문서를 복원했습니다." };
  }, { skeleton: true, ...(action === "recover" ? { document: (text: string) => section(text, body) } : {}) });
}
