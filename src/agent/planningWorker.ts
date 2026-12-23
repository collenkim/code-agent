import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from "fs";
import { dirname, isAbsolute, join, relative, sep } from "path";
import { z } from "zod";
import { writeAtomic } from "../core/atomic";
import { sha256 } from "../core/serialize";
import { sha } from "./docs";
import { runCrossProcess } from "./crossProcess";
import { storeDir } from "./plugins/store";
import { dispatchPlanning, mutatePlanning, requireRolePhase } from "./planning";
import { hashInput, inputFiles, invalidatePlanningCache, loadPlanning, readyProblems, ResultSchema, type PlanningState, type ResolvedResult, type TaskRecord } from "./planningState";
import { capturePlanningInput, planningWorkerHash as hash, safePlanningDirectory, workerRole, type PlanningWorkerInput } from "./planningWorkerInput";
import { preparePlanningWorkerDocuments } from "./planningWorkerDocuments";
import { capturePlanningCriticInput, criticPlanningResult, type PlanningCriticInput } from "./planningWorkerCritic";
import { crossEnabled } from "./hosts";
import { runtimeHost } from "./crossEnv";
import { reviewSourceBytes, reviewUpstream, type WorkerDelivery } from "./reviewWorkerState";
import { loadWork, type Work } from "./work";

const ConfigSchema = z.strictObject({
  schema: z.enum(["code-agent.agent-planning", "code-agent.agent-review"]), schemaVersion: z.literal(1),
  cli: z.string().refine(isAbsolute).refine(path => /\.(?:mjs|cjs|js)$/i.test(path)),
  host: z.strictObject({ schema: z.literal("agent-worker.host"), schemaVersion: z.literal(1), kind: z.enum(["codex", "claude"]),
    executable: z.string().refine(isAbsolute).refine(path => !/\.(?:cmd|bat|ps1|sh)$/i.test(path)),
    model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/), timeoutMs: z.number().int().min(10).max(600000),
    maxPromptBytes: z.number().int().min(1024).max(1024 * 1024), maxOutputBytes: z.number().int().min(1024).max(4 * 1024 * 1024) }),
});
export type PlanningWorkerConfig = z.infer<typeof ConfigSchema>;
interface PendingWrite { path: string; before: string | null; content: string }
const CoverageQuestions = z.array(z.strictObject({
  requirement: z.string().regex(/^R[1-9]\d*$/), quoteIndex: z.number().int().nonnegative(),
  clause: z.string().max(240), category: z.enum(["normal", "failure", "boundary", "regression"]),
  criterionIds: z.array(z.string().regex(/^AC-R[1-9]\d*-[1-9]\d*$/)).max(256),
  missing: z.enum(["acceptance", "test"]), question: z.string().min(1).max(1024),
})).max(64);
export type PlanningWorkerRecord = (PlanningWorkerInput | PlanningCriticInput) & {
  schemaVersion: 1; configHash: string; contextHash: string; deadline: string; outputsBefore: Record<string, string | null>;
  delivery: WorkerDelivery; status: "running" | "applying" | "accepted" | "needs-input" | "failed" | "cancelled";
  execution?: unknown; publication?: unknown; draft?: unknown; projection?: { sourceDocumentsHash: string; preparedDocumentsHash?: string; sourceSpecHash?: string };
  review?: { assessment: unknown; result: unknown; envelopeHash: string };
  reviewQuestions?: z.infer<typeof CoverageQuestions>;
  reviewQuestionsTruncated?: boolean;
  pending?: { result: ResolvedResult; writes: PendingWrite[] };
  error?: string;
}
function configFor(root: string, owner: "agent-planning" | "agent-review" = "agent-planning"): PlanningWorkerConfig {
  const path = join(storeDir(), owner + ".json");
  if (!existsSync(path)) throw new Error(`~/.code-agent/${owner}.json에 CLI·호스트·모델을 설정하세요. doc/planning-worker.md 참조.`);
  const config = ConfigSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  if (config.schema !== "code-agent." + owner) throw new Error("선택한 워커와 실행 설정의 종류가 다릅니다.");
  for (const candidate of [path, config.cli, config.host.executable]) {
    const stat = lstatSync(candidate), delta = relative(realpathSync(root), realpathSync(candidate));
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (!isAbsolute(delta) && delta !== ".." && !delta.startsWith(".." + sep))) {
      throw new Error("계획 워커 설정·실행 파일은 프로젝트 밖의 일반 파일이어야 합니다.");
    }
  }
  return config;
}
const taskReasons = {
  "duplicate-owner": "파일 소유 중복", "dependency-order": "선행 작업 순서 역전",
  "stage-order": "단계 순서 역전", "task-coverage": "작업별 요구와 파일·수락 기준 연결 누락",
};
const TaskIssue = z.object({ kind: z.enum(["duplicate-owner", "dependency-order", "stage-order", "task-coverage"]),
  taskId: z.string().max(32).regex(/^T[1-9]\d*$/) });

function call(config: PlanningWorkerConfig, command: string, paths: string[], cwd: string): Record<string, any> {
  const result = runCrossProcess(process.execPath, [config.cli, command, ...paths], cwd, process.env,
    command === "execute" ? config.host.timeoutMs + 45000 : 30000);
  if (result.error || result.status !== 0 || Buffer.byteLength(result.stdout) > 8 * 1024 * 1024) {
    let code = result.error?.code ?? "worker-failed";
    let detail = "";
    try {
      const error = JSON.parse(result.stdout);
      if (typeof error.code === "string") code = error.code;
      const issue = TaskIssue.safeParse(error.taskIssue);
      if (issue.success && code === (issue.data.kind === "task-coverage" ? "planning-coverage-missing" : "planning-reference-invalid")) {
        detail = " · " + issue.data.taskId + " " + taskReasons[issue.data.kind];
      }
    } catch { /* 원문은 오류에 싣지 않는다. */ }
    throw new Error("외부 계획 실행 실패: " + code.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 100) + detail);
  }
  const value = JSON.parse(result.stdout);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("계획 워커 응답 형식이 잘못됐습니다.");
  return value;
}
function jsonFile(directory: string, name: string, value: unknown): string {
  const path = join(directory, name + ".json");
  writeFileSync(path, JSON.stringify(value) + "\n", { flag: "wx" });
  return path;
}
const bytesHash = (root: string, path: string): string | null => {
  const bytes = reviewSourceBytes(root, path);
  return bytes === undefined ? null : sha256(bytes);
};
function contextHash(work: Work, state: PlanningState, record: TaskRecord): string {
  return hash({ id: work.active.id, target: work.active.target, phase: work.active.phase, base: work.active.baseCommit,
    cycle: work.active.cycle?.number ?? 1, revision: work.active.request?.revision ?? 1, upstream: reviewUpstream(work),
    manifest: work.manifest, order: work.order, stages: work.stages, task: record.task, inputs: inputFiles(work, record.task, state),
    dependencies: record.task.dependsOn.map(id => { const dep = state.tasks.find(item => item.task.id === id); return [id, dep?.task, dep?.attempts.at(-1)]; }),
    ...(record.task.role === "critic" ? { cross: crossEnabled(work.repoRoot) } : {}) });
}
function current(work: Work, state: PlanningState, taskId: string, dispatchId: string, applying = false) {
  const record = state.tasks.find(item => item.task.id === taskId), attempt = record?.attempts.at(-1), worker = attempt?.worker;
  if (!record || !attempt || !worker || attempt.dispatchId !== dispatchId || attempt.status !== "running" ||
      worker.status !== (applying ? "applying" : "running") || worker.delivery.status !== (applying ? "accepted" : "pending")) throw new Error("현재 실행 중인 외부 계획 배정이 아닙니다.");
  requireRolePhase(work, record.task.role);
  if (contextHash(work, state, record) !== worker.contextHash) throw new Error("배정 이후 계획 맥락이 바뀌었습니다.");
  for (const [path, expected] of Object.entries(worker.sourceHashes)) {
    const actual = bytesHash(work.repoRoot, path), pending = applying ? worker.pending?.writes.find(item => item.path === path) : undefined;
    if (actual !== expected && (!pending || actual !== sha256(pending.content))) throw new Error("배정 이후 계획 입력이 바뀌었습니다.");
  }
  if (!applying) {
    if (hashInput(work, state, record.task).hash !== attempt.inputHash) throw new Error("계획 입력 해시가 바뀌었습니다.");
    const problems = readyProblems(work, state, record);
    if (problems.length) throw new Error(problems.join("\n"));
  }
  return { record, attempt, worker };
}
/** dispatchPlanning의 잠금 안에서만 호출한다. 모델 실행은 이 잠금을 벗어난 뒤 한다. */
export function attachPlanningWorker(work: Work, state: PlanningState, record: TaskRecord, config: PlanningWorkerConfig): void {
  const critic = record.task.role === "critic", owner = critic ? "agent-review" : "agent-planning";
  if (config.schema !== "code-agent." + owner) throw new Error("선택한 워커와 실행 설정의 종류가 다릅니다.");
  if (critic && crossEnabled(work.repoRoot) && runtimeHost() !== config.host.kind) throw new Error("교차 검증 프로젝트의 외부 critic은 현재 메인 호스트와 같은 kind로 실행하세요.");
  const input = critic ? capturePlanningCriticInput(work, state, record) : capturePlanningInput(work, state, record), directory = join(work.repoRoot, input.directory);
  const requestPath = jsonFile(directory, "request", input.request), policyPath = jsonFile(directory, "policy", input.policy);
  jsonFile(directory, "host", config.host);
  const prepared = call(config, "prepare-dispatch", [requestPath, policyPath], directory);
  const delivery = prepared.delivery as WorkerDelivery;
  if (delivery?.status !== "pending" || delivery.revision !== 0 || delivery.identity?.worker !== owner || delivery.identity?.inputHash !== hash(input.request) ||
      hash(delivery.identity.binding) !== hash(input.request.binding) || delivery.receipt !== null) throw new Error("계획 배정 응답이 요청과 다릅니다.");
  const outputsBefore = Object.fromEntries(record.task.outputs.map(path => [path, bytesHash(work.repoRoot, path)]));
  record.attempts.at(-1)!.worker = { ...input, schemaVersion: 1, configHash: hash(config), contextHash: contextHash(work, state, record),
    deadline: new Date(Date.now() + config.host.timeoutMs + 45000).toISOString(), outputsBefore, delivery, status: "running" };
}
function proposalResult(work: Work, record: TaskRecord, proposal: Record<string, any>) {
  const attempt = record.attempts.at(-1)!, worker = attempt.worker!;
  const critic = record.task.role === "critic";
  const ready = proposal.result.status === "ready";
  const projection = !critic && ready ? preparePlanningWorkerDocuments(work, workerRole(record.task.role), proposal.workDocuments) : undefined;
  if (projection?.status === "blocked") throw new Error(projection.problems.join("\n"));
  const documents = projection?.documents ?? [];
  if (ready && hash(documents.map(item => item.path).sort()) !== hash([...record.task.outputs].sort())) throw new Error("계획 워커 출력이 배정된 문서 집합과 다릅니다.");
  const result = critic ? criticPlanningResult(work, record, proposal) : ResultSchema.parse({ taskId: record.task.id, dispatchId: attempt.dispatchId, inputHash: attempt.inputHash,
    status: ready ? "completed" : "needs-input", summary: ready ? "외부 계획 문서 검증 완료" : "외부 계획 워커가 추가 근거 또는 결정을 요청했습니다.",
    evidence: [{ path: work.active.spec, line: 1 }], facts: [], findings: [], artifacts: documents,
    questions: proposal.result.questions.map((question: { question: string; reason: string }, index: number) => ({ id: "Q" + (index + 1),
      question: question.question + "\n" + question.reason, requirements: record.task.requirements })) }) as ResolvedResult;
  if (!critic && ((!ready && !result.questions.length) || (ready && result.questions.length))) throw new Error("계획 결과의 상태와 질문이 다릅니다.");
  const writes: PendingWrite[] = documents.map(item => ({ ...item, before: worker.outputsBefore[item.path] }));
  if (result.questions.length) {
    const path = `doc/work/${work.active.id}/questions.md`;
    let content = reviewSourceBytes(work.repoRoot, path)?.toString("utf8") ?? "# 질문\n";
    let next = Math.max(0, ...[...content.matchAll(/^## Q(\d+)\b/gm)].map(match => Number(match[1]))) + 1;
    result.questions = result.questions.map(question => ({ ...question, id: "Q" + next++ }));
    for (const question of result.questions) content += `\n## ${question.id} · ${record.task.title}\n${question.question}\n[Requirements]: ${question.requirements.join(", ")}\n[Origin]: ${record.task.id}\n[Answer]:\n`;
    writes.push({ path, before: bytesHash(work.repoRoot, path), content });
  }
  return { pending: { result, writes }, projection: projection && { sourceDocumentsHash: projection.sourceDocumentsHash,
    preparedDocumentsHash: projection.preparedDocumentsHash, sourceSpecHash: projection.sourceSpecHash } };
}
/** 수신 영수증·쓰기 내용을 먼저 저장한다. 부분 쓰기 뒤에도 running이므로 승인 게이트는 열리지 않는다. */
export function finishPlanningWorker(work: Work, taskId: string, dispatchId: string, write = writeAtomic): string {
  return mutatePlanning(work, state => {
    const { attempt, worker } = current(work, state, taskId, dispatchId, true), pending = worker.pending!;
    if (!pending) throw new Error("복구할 계획 문서가 없습니다.");
    // 모든 대상부터 검사한다. 다른 편집이 있으면 한 파일도 더 쓰지 않는다.
    for (const item of pending.writes) {
      const actual = bytesHash(work.repoRoot, item.path);
      if (actual !== item.before && actual !== sha256(item.content)) throw new Error("계획 문서가 수신 이후 변경됐습니다: " + item.path);
    }
    for (const item of pending.writes) {
      if (bytesHash(work.repoRoot, item.path) === sha256(item.content)) continue;
      safePlanningDirectory(work.repoRoot, dirname(item.path).replace(/\\/g, "/"));
      write(join(work.repoRoot, item.path), item.content);
    }
    invalidatePlanningCache();
    current(work, state, taskId, dispatchId, true);
    for (const item of pending.writes) if (bytesHash(work.repoRoot, item.path) !== sha256(item.content)) throw new Error("반영 중 계획 문서가 바뀌었습니다.");
    attempt.result = pending.result; attempt.resultHash = sha(JSON.stringify(pending.result));
    attempt.outputs = Object.fromEntries(pending.result.artifacts.map(item => [item.path, sha256(item.content)]));
    for (const question of pending.result.questions) state.questionOrigins = { ...state.questionOrigins, [question.id]: taskId };
    attempt.status = pending.result.status; worker.status = attempt.status === "completed" ? "accepted" : "needs-input";
    delete worker.pending; delete attempt.error;
    return JSON.stringify({ taskId, dispatchId, status: attempt.status, receipt: worker.delivery.receipt,
      reviewQuestions: worker.reviewQuestions, reviewQuestionsTruncated: worker.reviewQuestionsTruncated });
  });
}
/** 임의 결과 파일을 받지 않는다. 여기서 직접 실행한 CLI의 봉투만 수신한다. */
export function executePlanningWorker(work: Work, taskId: string, config: PlanningWorkerConfig,
  reload: () => Work = () => requireWork(work.repoRoot), checkConfig?: () => PlanningWorkerConfig,
  materialize = finishPlanningWorker): string {
  const opened = loadPlanning(work).tasks.find(item => item.task.id === taskId)?.attempts.at(-1);
  if (!opened?.worker) throw new Error("외부 계획 배정이 없습니다.");
  const dispatchedWork = work;
  const dispatchId = opened.dispatchId, worker = opened.worker, directory = join(work.repoRoot, worker.directory);
  const critic = worker.request.schema === "agent-review.request";
  const currentConfig = checkConfig ?? (() => configFor(dispatchedWork.repoRoot, critic ? "agent-review" : "agent-planning"));
  const request = join(directory, "request.json"), policy = join(directory, "policy.json"), host = join(directory, "host.json");
  try {
    if (hash(config) !== worker.configHash || hash(currentConfig()) !== worker.configHash) throw new Error("계획 실행 설정이 바뀌었습니다.");
    for (const [path, expected] of [[request, worker.request], [policy, worker.policy], [host, config.host]] as const) {
      if (hash(JSON.parse(readFileSync(path, "utf8"))) !== hash(expected)) throw new Error("저장된 계획 실행 입력이 바뀌었습니다.");
    }
    mutatePlanning(dispatchedWork, state => current(reload(), state, taskId, dispatchId));
    const { status: _status, validation: _validation, ...envelope } = call(config, "execute", [request, policy, host], directory);
    if (envelope.modelCalled && (!envelope.execution || envelope.execution.host !== config.host.kind || envelope.execution.requestedModel !== config.host.model)) throw new Error("계획 실행 기록의 호스트·모델이 다릅니다.");
    const execution = jsonFile(directory, "execution", envelope);
    const delivery = jsonFile(directory, "delivery", worker.delivery);
    let proposal: Record<string, any>;
    if (critic) proposal = call(config, "prepare-execution-acceptance", [request, execution, delivery, policy], directory);
    else {
      const publicationPolicy = jsonFile(directory, "publication-policy", { schema: "agent-planning.publication-policy", schemaVersion: 1,
        requestHash: hash(worker.request), executionHash: hash(envelope), projectId: worker.request.projectId,
        root: worker.policy.projects[0].root, directory: "published", revision: dispatchId, limits: { maxFileBytes: 1024 * 1024, maxTotalBytes: 8 * 1024 * 1024 } });
      call(config, "publish", [request, execution, delivery, policy, publicationPolicy], directory);
      proposal = call(config, "prepare-publication-acceptance", [request, execution, delivery, policy, publicationPolicy], directory);
    }
    work = reload();
    mutatePlanning(dispatchedWork, state => {
      const { record, worker: latest } = current(work, state, taskId, dispatchId);
      if (hash(currentConfig()) !== latest.configHash || proposal.expectedRevision !== latest.delivery.revision || proposal.expectedStateHash !== hash(latest.delivery) ||
          proposal.nextState?.status !== "accepted" || proposal.nextState.revision !== latest.delivery.revision + 1 ||
          hash(proposal.nextState.identity) !== hash(latest.delivery.identity) || proposal.nextState.receipt?.resultId !== (critic ? envelope.result?.resultId : envelope.resultId) ||
          proposal.nextState.receipt?.resultHash !== hash(critic ? envelope : proposal.result) || proposal.envelopeHash !== hash(envelope)) throw new Error("계획 수신 제안이 현재 배정과 다릅니다.");
      const converted = proposalResult(work, record, proposal);
      for (const item of converted.pending.writes) if (bytesHash(work.repoRoot, item.path) !== item.before) throw new Error("실행 중 출력 문서가 바뀌었습니다.");
      latest.delivery = proposal.nextState; latest.execution = envelope.execution; latest.publication = proposal.publication; latest.draft = proposal.draft;
      if (critic) latest.review = { assessment: proposal.assessment, result: proposal.result, envelopeHash: proposal.envelopeHash };
      else if (proposal.reviewQuestions !== undefined) {
        latest.reviewQuestions = CoverageQuestions.parse(proposal.reviewQuestions);
        latest.reviewQuestionsTruncated = z.boolean().parse(proposal.reviewQuestionsTruncated);
      }
      latest.pending = converted.pending; latest.projection = converted.projection; latest.status = "applying";
    });
    return materialize(reload(), taskId, dispatchId);
  } catch (error) {
    mutatePlanning(dispatchedWork, state => {
      const attempt = state.tasks.find(item => item.task.id === taskId)?.attempts.at(-1);
      if (attempt?.dispatchId !== dispatchId || attempt.status !== "running" || attempt.worker?.status !== "running") return;
      attempt.status = "failed"; attempt.error = error instanceof Error ? error.message : "외부 계획 실행 실패";
      attempt.worker.status = "failed"; attempt.worker.error = attempt.error;
      attempt.worker.delivery = { ...attempt.worker.delivery, revision: attempt.worker.delivery.revision + 1, status: "superseded" };
    });
    throw error;
  }
}
function requireWork(root: string): Work {
  const work = loadWork(root);
  if (!work?.active.planningVersion) throw new Error("진행 중인 계획 작업이 필요합니다.");
  return work;
}
export function runPlanningWorker(root: string, id: string): string {
  const record = loadPlanning(requireWork(root)).tasks.find(item => item.task.id === id);
  if (!record) throw new Error("준비된 계획 작업 ID가 필요합니다.");
  const config = configFor(root, record.task.role === "critic" ? "agent-review" : "agent-planning");
  let dispatched = false;
  const output = dispatchPlanning(root, id, (work, state, record) => { attachPlanningWorker(work, state, record, config); dispatched = true; });
  return dispatched ? executePlanningWorker(requireWork(root), id, config) : output;
}
export function recoverPlanningWorker(root: string, id: string): string {
  const work = requireWork(root), attempt = loadPlanning(work).tasks.find(item => item.task.id === id)?.attempts.at(-1);
  if (!attempt?.worker?.pending) throw new Error("복구할 외부 계획 문서가 없습니다.");
  return finishPlanningWorker(work, id, attempt.dispatchId);
}
