/** 외부 리뷰 수신 기록. 호스트 hook의 세션 ID와 호출자가 발급한 배정 ID를 구분한다. */
import { lstatSync, readFileSync } from "fs";
import { isAbsolute, join } from "path";
import { verifyFile } from "./layout";
import { canonicalJson, sha256 } from "../core/serialize";
import type { ReviewRound } from "./review";
import type { Work } from "./work";

export interface WorkerArtifact { id: string; projectId: string; kind: string; path: string; revision: string; sha256: string }
export interface WorkerRequest {
  schema: "agent-review.request"; schemaVersion: 2; requestId: string; projectId: string;
  kind: "implementation"; subjectHash: string; binding: Record<string, unknown>;
  criteria: { id: string; description: string }[]; artifacts: WorkerArtifact[];
}
export interface WorkerDelivery {
  schema: string; schemaVersion: number; revision: number; identity: Record<string, unknown>;
  status: "pending" | "accepted" | "cancelled" | "superseded";
  receipt: null | { resultId: string; resultHash: string };
}
export interface WorkerResult {
  resultId: string; status: "no-findings" | "changes-requested" | "needs-context";
  findings: { id: string; severity: string; criterionIds: string[]; artifactIds: string[]; description: string }[];
  questions: { id: string; question: string; reason: string }[];
}
export interface ReviewWorkerRecord {
  schemaVersion: 1; dispatchId: string; directory: string;
  status: "running" | "accepted" | "needs-context" | "failed" | "cancelled";
  sourceHashes: Record<string, string | null>; sourceHash: string; evidenceHash: string; configHash: string;
  artifactPaths: Record<string, string>; request: WorkerRequest; policy: unknown;
  references?: {
    questions: { id: string; criterionIds: string[] }[];
    findings: { id: string; reviewId: string; criterionIds: string[];
      locations: { artifactId: string; path: string; startLine?: number; endLine?: number; checkId?: string }[] }[];
  };
  delivery: WorkerDelivery; result?: WorkerResult; envelopeHash?: string;
  execution?: unknown; error?: string;
}
/** 저장소 내부 일반 파일만 캡처한다. 링크·junction·hardlink·ADS를 따라가지 않는다. */
export function reviewSourceBytes(root: string, path: string): Buffer | undefined {
  if (isAbsolute(path) || /[\\:\x00-\x1f]/.test(path) || path.split("/").some(part => !part || part === "." || part === "..")) {
    throw new Error("리뷰 입력은 저장소 상대 경로여야 합니다.");
  }
  let full = root;
  const parts = path.split("/");
  for (let index = 0; index < parts.length; index++) {
    full = join(full, parts[index]);
    let stat;
    try { stat = lstatSync(full); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    if (stat.isSymbolicLink() || (index < parts.length - 1 ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) {
      throw new Error("리뷰 입력의 링크 또는 파일 종류가 허용되지 않습니다.");
    }
    if (index === parts.length - 1 && stat.size > 1024 * 1024) throw new Error("리뷰 입력 파일이 1 MiB를 넘었습니다.");
  }
  const before = lstatSync(full), bytes = readFileSync(full), after = lstatSync(full);
  if (bytes.length > 1024 * 1024 || after.isSymbolicLink() || after.nlink !== 1 ||
      before.ino !== after.ino || before.dev !== after.dev || before.size !== after.size || before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs) throw new Error("리뷰 입력을 읽는 동안 파일이 바뀌었습니다.");
  return bytes;
}
export function unchangedReviewSources(root: string, hashes: Record<string, string | null>): boolean {
  try {
    return Object.entries(hashes).every(([path, hash]) => {
      const bytes = reviewSourceBytes(root, path);
      return (bytes === undefined ? null : sha256(bytes)) === hash;
    });
  } catch { return false; }
}
export function reviewEvidenceHash(work: Work): string {
  const path = verifyFile(work.repoRoot, work.active.id, work.active.target).slice(work.repoRoot.length + 1).replace(/\\/g, "/");
  const bytes = reviewSourceBytes(work.repoRoot, path);
  if (!bytes) throw new Error("검증 기록이 없습니다.");
  const evidence = JSON.parse(bytes.toString("utf8"));
  return sha256(canonicalJson({ baseCommit: evidence.baseCommit, treeHash: evidence.treeHash, manifestHash: evidence.manifestHash,
    planHash: evidence.planHash, rounds: evidence.rounds, testCases: evidence.testCases,
    runs: evidence.runs.filter((run: { phase: string }) => run.phase === "check" || run.phase === "test") }));
}
export function reviewUpstream(work: Work): unknown {
  const { readWorkBinding } = require("./master/store") as typeof import("./master/store");
  const links = readWorkBinding(work.repoRoot, work.active.id)?.links;
  if (!links || ![links.missionId, links.taskId, links.attemptId, links.planVersion].some(Boolean)) return null;
  const version = Number(links.planVersion);
  if (!links.missionId || !links.taskId || !links.attemptId || !/^\d+$/.test(links.planVersion ?? "") || !Number.isSafeInteger(version) || version < 1) throw new Error("master 인계 식별자와 양의 정수 planVersion이 필요합니다.");
  return { missionId: links.missionId, taskId: links.taskId, attemptId: links.attemptId, planVersion: version };
}
export function workerInputsCurrent(work: Work, worker: ReviewWorkerRecord): boolean {
  try { return work.active.id === worker.request.binding.workId && work.active.target === worker.request.binding.target &&
    (work.active.cycle?.number ?? 1) === worker.request.binding.cycle && (work.active.request?.revision ?? 1) === worker.request.binding.requirementRevision &&
    canonicalJson(reviewUpstream(work)) === canonicalJson(worker.request.binding.upstream) && unchangedReviewSources(work.repoRoot, worker.sourceHashes) && reviewEvidenceHash(work) === worker.evidenceHash; } catch { return false; }
}
export function workerInputChanged(work: Work, round: ReviewRound): boolean {
  const worker = [...(round.reviewers ?? [])].reverse().find(run => run.worker)?.worker;
  return !!worker && !workerInputsCurrent(work, worker);
}
export function pendingReviewContext(round: ReviewRound) {
  const last = [...(round.reviewers ?? [])].reverse().find(run => run.worker && ["accepted", "needs-context"].includes(run.worker.status))?.worker;
  return last?.status === "needs-context" ? last : undefined;
}
export function workerReviewProblems(work: Work, round: ReviewRound): string[] {
  const worker = [...(round.reviewers ?? [])].reverse().find(run => run.worker)?.worker;
  if (!worker) return [];
  if (pendingReviewContext(round)) return ["외부 리뷰에 추가 근거가 필요합니다 — code-agent review worker status 로 미해결 질문과 supplementalFile을 확인하세요. 사용자가 추적 파일을 지정한 뒤 code-agent review worker 로 재검토하세요."];
  if (worker.status !== "accepted") return [];
  if (worker.delivery.status !== "accepted" || !worker.envelopeHash ||
      worker.delivery.receipt?.resultHash !== worker.envelopeHash ||
      worker.delivery.receipt?.resultId !== worker.result?.resultId) return ["외부 리뷰 수신 영수증이 유효하지 않습니다."];
  return workerInputsCurrent(work, worker) ? [] : ["외부 리뷰 뒤 입력 또는 검증 기록이 바뀌었습니다 — 현재 입력으로 다시 검증·리뷰하세요."];
}
