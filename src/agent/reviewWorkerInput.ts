import { execFileSync } from "child_process";
import { mkdirSync, lstatSync, writeFileSync } from "fs";
import { join } from "path";
import { canonicalJson, sha256 } from "../core/serialize";
import { docPaths } from "./docs";
import { loadEvidence, planPaths, stageProblems } from "./evidence";
import { planFile, verifyFile, workDocsDir } from "./layout";
import { POLICY_KINDS } from "./schemas";
import { acceptanceCriteria, parseTestCases, workDocPath } from "./workDocs";
import { reviewUpstream, reviewEvidenceHash, reviewSourceBytes, unchangedReviewSources, type WorkerRequest } from "./reviewWorkerState";
import type { ReviewRound } from "./review";
import type { Work } from "./work";

export const workerHash = (value: unknown): string => sha256(canonicalJson(value));
export function captureReviewInput(work: Work, round: ReviewRound, dispatchId: string, attempt: number) {
  const { repoRoot, active } = work;
  if (stageProblems(work, "check").length || stageProblems(work, "test").length) throw new Error("현재 트리의 check·test 통과 증거가 필요합니다.");
  const subject = { kind: "implementation-review", round: round.round, openedAt: round.at,
    treeHash: round.treeHash, planHash: round.planHash, manifestHash: round.manifestHash, baseCommit: round.baseCommit };
  const projectId = "project-" + sha256(process.platform === "win32" ? repoRoot.toLowerCase() : repoRoot).slice(0, 24);
  const request: WorkerRequest = { schema: "agent-review.request", schemaVersion: 2, requestId: dispatchId, projectId,
    kind: "implementation", subjectHash: workerHash(subject), criteria: [], artifacts: [],
    binding: { owner: "code-agent", workId: active.id, target: active.target, cycle: active.cycle?.number ?? 1,
      requirementRevision: active.request?.revision ?? 1, taskId: "review:" + round.round, dispatchId, attempt, upstream: reviewUpstream(work), subject } };
  const directory = workDocsDir(active.id).replace(/^doc\/work\//, ".code-agent/work/") + "/review-worker/" + dispatchId;
  const root = join(repoRoot, directory, "inputs");
  let parent = repoRoot;
  for (const segment of (directory + "/inputs").split("/")) {
    parent = join(parent, segment);
    try { mkdirSync(parent); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const stat = lstatSync(parent);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("리뷰 스냅샷 경로가 일반 디렉터리가 아닙니다.");
  }
  const sourceHashes: Record<string, string | null> = {}, artifactPaths: Record<string, string> = {};
  const captured = new Map<string, Buffer | undefined>();
  let total = 0;
  const read = (path: string): Buffer | undefined => {
    if (captured.has(path)) return captured.get(path);
    const bytes = reviewSourceBytes(repoRoot, path);
    captured.set(path, bytes); sourceHashes[path] = bytes === undefined ? null : sha256(bytes);
    return bytes;
  };
  const add = (id: string, kind: string, path: string, bytes: Buffer | undefined) => {
    if (bytes === undefined) return;
    total += bytes.length;
    if (bytes.length > 1024 * 1024 || total > 1024 * 1024) throw new Error("리뷰 입력 합계가 1 MiB를 넘었습니다.");
    const snapshot = id + ".txt";
    writeFileSync(join(root, snapshot), bytes, { flag: "wx" });
    request.artifacts.push({ id, kind, projectId, path: snapshot, revision: dispatchId, sha256: sha256(bytes) });
    artifactPaths[id] = path;
  };
  add("request", "request", active.spec, read(active.spec));
  for (const [id, kind] of [["01-requirements", "requirements"], ["02-analysis", "design"], ["03-design", "design"],
    ["04-functional", "requirements"], ["07-test-spec", "test-spec"]] as const) {
    const path = workDocPath(active.id, id);
    add(id, kind, path, read(path));
  }
  const plan = planFile(repoRoot, active.id, active.target);
  // planFile은 절대 경로이므로 승인 계획의 실제 저장 경로를 상대 경로로 고정한다.
  const planRelative = plan.slice(repoRoot.length + 1).replace(/\\/g, "/");
  add("plan", "plan", planRelative, read(planRelative));
  let policyIndex = 0;
  for (const kind of POLICY_KINDS) for (const path of docPaths(work.manifest, kind)) add("policy-" + (++policyIndex), "policy", path, read(path));
  const functional = read(workDocPath(active.id, "04-functional"))?.toString("utf8") ?? "";
  request.criteria = acceptanceCriteria(functional).map(id => ({ id,
    description: functional.split(/\r?\n/).find(line => new RegExp("\\b" + id + "\\b").test(line))?.trim() || id }));
  if (!request.criteria.length) throw new Error("리뷰할 수락 기준이 없습니다.");
  let index = 0;
  for (const path of planPaths(work)) {
    const bytes = read(path);
    if (bytes !== undefined) add("code-" + (++index), "code", path, bytes);
    else {
      const previous = execFileSync("git", ["show", active.baseCommit + ":" + path], { cwd: repoRoot, windowsHide: true, maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
      add("code-" + (++index), "diff", path, Buffer.concat([Buffer.from("삭제된 파일: " + path + "\n기준 커밋 내용:\n"), previous]));
    }
  }
  const evidencePath = verifyFile(repoRoot, active.id, active.target).slice(repoRoot.length + 1).replace(/\\/g, "/");
  const evidenceHash = reviewEvidenceHash(work);
  const evidenceBytes = read(evidencePath);
  const evidence = evidenceBytes ? JSON.parse(evidenceBytes.toString("utf8")) as NonNullable<ReturnType<typeof loadEvidence>> : undefined;
  if (!evidence) throw new Error("검증 기록이 없습니다.");
  const cases = parseTestCases(read(workDocPath(active.id, "07-test-spec"))?.toString("utf8") ?? "");
  const runs = evidence.runs.filter(run => run.round === evidence.rounds && (run.phase === "check" || run.phase === "test"));
  const record = { schema: "agent-review.verification", schemaVersion: 1, subjectHash: request.subjectHash,
    inputHash: workerHash(request), checks: cases.map(tc => {
      const result = evidence.testCases.find(item => item.id === tc.id);
      return { id: tc.id, criterionIds: tc.acceptance, status: result?.status === "passed" ? "PASS" : result?.status === "failed" ? "FAIL" : "NOT_RUN",
        command: runs.filter(run => run.phase === "test").map(run => run.command).join("\n") || "미실행",
        summary: JSON.stringify({ case: tc, evidence: result ?? null, runs }) };
    }) };
  add("verification", "verification", evidencePath, Buffer.from(JSON.stringify(record, null, 2) + "\n"));
  const policy = { schema: "agent-worker.artifact-policy", schemaVersion: 1, requestHash: workerHash(request),
    limits: { maxFileBytes: 1024 * 1024, maxTotalBytes: 1024 * 1024 },
    projects: [{ projectId, root, inputs: request.artifacts.map(artifact => ({ path: artifact.path, type: "file", revision: artifact.revision })), outputs: [] }] };
  if (!unchangedReviewSources(repoRoot, sourceHashes)) throw new Error("리뷰 입력 캡처 중 원본이 바뀌었습니다.");
  if (reviewEvidenceHash(work) !== evidenceHash) throw new Error("입력 캡처 중 검증 기록이 바뀌었습니다.");
  delete sourceHashes[evidencePath];
  return { directory, request, policy, sourceHashes, evidenceHash, sourceHash: workerHash({ sourceHashes, evidenceHash }), artifactPaths };
}
