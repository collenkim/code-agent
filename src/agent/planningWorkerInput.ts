import { mkdirSync, lstatSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { canonicalJson, sha256 } from "../core/serialize";
import { inputFiles, hashInput, type PlanningState, type TaskRecord } from "./planningState";
import { reviewSourceBytes, reviewUpstream, unchangedReviewSources, type WorkerArtifact } from "./reviewWorkerState";
import { sourceItems } from "./sourceTrace";
import { workDocsDir } from "./layout";
import type { Work } from "./work";

export const planningWorkerHash = (value: unknown): string => sha256(canonicalJson(value));
export type PlanningWorkerRole = "analysis" | "design" | "plan";
export function workerRole(role: string): PlanningWorkerRole {
  if (role !== "analysis" && role !== "design" && role !== "plan") throw new Error("외부 계획 워커는 analysis·design·plan 역할만 지원합니다.");
  return role;
}
/** 모델이 경로를 선택하지 않는다. 배정 입력을 같은 상대 경로의 불변 스냅샷에 옮긴다. */
export function capturePlanningInput(work: Work, state: PlanningState, record: TaskRecord) {
  const role = workerRole(record.task.role), attempt = record.attempts.at(-1)!;
  const snapshot = capturePlanningSnapshot(work, state, record);
  const { root, projectId, artifacts, sourceHashes, directory } = snapshot;
  safePlanningDirectory(root, "published");
  const binding = planningWorkerBinding(work, record, { kind: "planning", phase: role === "analysis" ? "requirements" : role, sourceInputHash: attempt.inputHash, planHash: null });
  const spec = reviewSourceBytes(root, work.active.spec)?.toString("utf8");
  const items = spec ? sourceItems(spec) : [];
  if (!items.length) throw new Error("확정 지시서의 요구 원문이 필요합니다.");
  const request = { schema: "agent-planning.request" as const, schemaVersion: 2, requestId: attempt.dispatchId, projectId,
    phase: binding.subject.phase, sourceRequest: items.map(item => item.text).join("\n"),
    scope: { include: work.order.scope.length ? work.order.scope : [...new Set([work.manifest.domainBase, ...work.stages.map(stage => stage.base).filter((base): base is string => !!base)])],
      exclude: [], preserve: work.order.preserve }, artifacts, binding };
  return { directory, request, policy: planningInputPolicy(request, root), sourceHashes };
}
export function planningWorkerBinding<S>(work: Work, record: TaskRecord, subject: S) {
  const attempt = record.attempts.at(-1)!;
  return { owner: "code-agent", workId: work.active.id, target: work.active.target,
    cycle: work.active.cycle?.number ?? 1, requirementRevision: work.active.request?.revision ?? 1,
    taskId: record.task.id, dispatchId: attempt.dispatchId, attempt: record.attempts.length, upstream: reviewUpstream(work), subject };
}
/** 계획 작성과 critic이 같은 고정 입력 규칙을 사용한다. 원본 경로의 참조 ID는 단계가 바뀌어도 같다. */
export function capturePlanningSnapshot(work: Work, state: PlanningState, record: TaskRecord) {
  const attempt = record.attempts.at(-1)!;
  const projectId = "project-" + sha256(process.platform === "win32" ? work.repoRoot.toLowerCase() : work.repoRoot).slice(0, 24);
  const directory = `.code-agent/work/${work.active.id}/planning-worker/${attempt.dispatchId}`;
  const root = join(work.repoRoot, directory, "snapshot");
  safePlanningDirectory(work.repoRoot, directory + "/snapshot");
  const sourceHashes: Record<string, string | null> = {}, artifacts: WorkerArtifact[] = [];
  let total = 0;
  const sources = inputFiles(work, record.task, state);
  // 답변도 모델 입력에 포함한다. 기존 입력 해시는 해당 작업에 관련된 질문을 묶는다.
  const questionPath = `doc/work/${work.active.id}/questions.md`;
  const paths = [...new Set([...sources, questionPath, "AGENTS.md", "CLAUDE.md"])].sort();
  for (const path of paths) {
    const bytes = reviewSourceBytes(work.repoRoot, path);
    sourceHashes[path] = bytes === undefined ? null : sha256(bytes);
    if (!bytes) continue;
    total += bytes.length;
    if (total > 1024 * 1024) throw new Error("계획 입력 합계가 1 MiB를 넘었습니다.");
    safePlanningDirectory(root, dirname(path).replace(/\\/g, "/"));
    writeFileSync(join(root, path), bytes, { flag: "wx" });
    const kind = path === work.active.spec ? "request" : path === workDocsDir(work.active.id) + "/plan.json" ? "plan" : /01-requirements\.md$/.test(path) ? "requirements" :
      /(?:03-design|04-functional)\.md$/.test(path) ? "design" : /07-test-spec\.md$/.test(path) ? "test-spec" : "code";
    artifacts.push({ id: "source-" + sha256(path).slice(0, 24), projectId, kind, path, revision: attempt.dispatchId, sha256: sha256(bytes) });
  }
  safePlanningDirectory(root, ".worker-context");
  const addContext = (path: string, kind: string, value: unknown) => {
    const bytes = Buffer.from(JSON.stringify(value) + "\n"); total += bytes.length;
    if (bytes.length > 1024 * 1024 || total > 1024 * 1024) throw new Error("계획 입력 합계가 1 MiB를 넘었습니다.");
    writeFileSync(join(root, path), bytes, { flag: "wx" });
    artifacts.push({ id: "context-" + sha256(path).slice(0, 24), projectId, kind, path, revision: attempt.dispatchId, sha256: sha256(bytes) });
  };
  addContext(".worker-context/context.json", "contract", { schema: "code-agent.planning-context", schemaVersion: 1,
    task: record.task, kind: work.order.kind, target: work.active.target, stages: work.stages, domainBase: work.manifest.domainBase,
    ...(record.task.role === "critic" ? { previousReview: record.attempts.slice(0, -1).reverse().find(item => item.result)?.result ?? null } : {}),
    instructions: record.task.role === "critic" ? ["기준별 검토만 수행한다. 문서·계획을 수정하거나 승인하지 않는다.",
      "지적은 실제 원본 경로의 줄을 인용한다. .worker-context의 생성 자료는 지적의 원본 근거가 아니다.",
      "직전 검토가 있으면 차단 지적의 해결과 수정 영향부터 확인한다. 새 중대 문제는 차단하고 바뀌지 않은 곳의 문구·배치를 반복 지적하지 않는다.",
      "미확인 정책·자료는 질문으로 반환하며 차단 지적과 권고 지적의 심각도를 유지한다."] : ["기존 작업 문서 게이트에 필요한 documentation 상세 필드를 채운다.",
      "요구 문서의 sourceQuotes에는 아래 지시서에서 확인한 원문만 사용한다.",
      "기존 선행 문서와 근거를 유지하고 선언된 단계 키·범위·보존 조건을 따른다.",
      "고정 입력이 부족하면 needs-context 질문을 반환하며 정책을 추측하지 않는다."],
    dependencies: record.task.dependsOn.map(id => ({ id, result: state.tasks.find(item => item.task.id === id)?.attempts.at(-1)?.result })) });
  for (const id of record.task.dependsOn) {
    const dep = state.tasks.find(item => item.task.id === id), draft = dep?.attempts.at(-1)?.worker?.draft;
    if (draft && (dep?.task.role === "analysis" || dep?.task.role === "design")) addContext(`.worker-context/${id}.draft.json`, dep.task.role === "analysis" ? "requirements" : "design", draft);
  }
  if (!unchangedReviewSources(work.repoRoot, sourceHashes) || hashInput(work, state, record.task).hash !== attempt.inputHash) throw new Error("계획 입력 캡처 중 원본이 바뀌었습니다.");
  return { directory, root, projectId, artifacts, sourceHashes };
}
export function planningInputPolicy(request: { projectId: string; artifacts: WorkerArtifact[] }, root: string) {
  return { schema: "agent-worker.artifact-policy", schemaVersion: 1, requestHash: planningWorkerHash(request),
    limits: { maxFileBytes: 1024 * 1024, maxTotalBytes: 1024 * 1024 },
    projects: [{ projectId: request.projectId, root, inputs: request.artifacts.map(artifact => ({ path: artifact.path, type: "file", revision: artifact.revision })), outputs: [] }] };
}
/** 이미 있는 부모도 링크가 아닌지 검사한다. 삭제·자동 잠금 회수는 하지 않는다. */
export function safePlanningDirectory(root: string, path: string): void {
  let current = root;
  for (const part of path.split("/")) {
    if (part === ".") continue;
    if (!part || part === ".." || /[\\:]/.test(part)) throw new Error("계획 스냅샷 경로가 잘못됐습니다.");
    current = join(current, part);
    try { mkdirSync(current); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const stat = lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("계획 경로는 일반 디렉터리여야 합니다.");
  }
}
export type PlanningWorkerInput = ReturnType<typeof capturePlanningInput>;
