import { crossAttemptsOf, orphanView, type CrossAttempt } from "../crossRecord";
import { crossPointState } from "../retryPolicy";
import { loadReview, type ReviewLog } from "../review";
import { loadActive } from "../layout";
import type { RunRecord } from "./store";

/** 교차 판정만 투영한다. 지적 본문과 모델 출력, 동의 원문은 전송하지 않는다. */
export function reviewOfRun(run: Pick<RunRecord, "runId" | "workId" | "acceptedAt">, log: ReviewLog, final: boolean) {
  const round = log.rounds.at(-1);
  if (!round || (run.workId && run.workId !== log.id)) return undefined;
  const point = crossPointState(orphanView(crossAttemptsOf(round)));
  const attempt = (point.running ?? point.completed ?? point.stoppedBy ?? point.lastFailure) as CrossAttempt | undefined;
  if (!attempt || attempt.masterRunId !== run.runId || !(Date.parse(attempt.startedAt) >= Date.parse(run.acceptedAt))) return undefined;
  const base = { version: 1, workId: log.id, round: round.round, attempt: attempt.n, host: attempt.host };
  if (point.state === "completed") {
    if (!attempt.result?.trim()) return undefined;
    return { ...base, state: attempt.result.trim() === "- 없음" ? "passed" : "findings" };
  }
  if (point.state === "running" && !final) return { ...base, state: "running" };
  if (point.state === "running" || (point.state !== "stopped" && attempt.kind === "interrupted"))
    return { ...base, state: "interrupted", reason: "interrupted" };
  return { ...base, state: point.state === "stopped" ? "stopped" : "failed", reason: attempt.class };
}

export function developmentReview(root: string, run: RunRecord, final: boolean) {
  try {
    const work = loadActive(root) ?? run.reviewSource;
    if (!work || (run.workId && run.workId !== work.id)) return undefined;
    const log = loadReview(root, work.id, work.target);
    if (log?.id === work.id && log.target === work.target) return reviewOfRun(run, log, final);
  } catch {
    // 관측 실패로 다른 실행의 결과를 가져오거나 호스트 종료 처리를 방해하지 않는다.
  }
  return undefined;
}
