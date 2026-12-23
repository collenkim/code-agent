import assert from "node:assert/strict";
import { test } from "node:test";
import type { CrossAttempt } from "../agent/crossRecord";
import type { ReviewLog } from "../agent/review";
import { reviewOfRun } from "../agent/master/developmentReview";

const at = "2020-01-01T00:00:00.000Z";
const run = { runId: "run-1", workId: "ORD-1", acceptedAt: at };
function report(patch: Partial<CrossAttempt>, final = true) {
  const attempt: CrossAttempt = { masterRunId: run.runId, n: 1, host: "codex", mode: "review",
    startedAt: at, endedAt: at, detail: "로그 원문", ...patch };
  const log: ReviewLog = { id: "ORD-1", target: "orders", rounds: [{ round: 2, at,
    baseCommit: "base", treeHash: "tree", planHash: "plan", manifestHash: "manifest", crossAttempts: [attempt] }] };
  return reviewOfRun(run, log, final);
}

test("같은 관리 실행의 교차 판정만 남기고 리뷰 본문과 오류 원문을 제외한다", () => {
  assert.deepEqual(report({ class: "completed", result: "- 없음" }),
    { version: 1, workId: "ORD-1", round: 2, attempt: 1, host: "codex", state: "passed" });
  assert.equal(report({ class: "completed", result: "| X1 | file | 계획 안 | 열림 | 내용 |" })?.state, "findings");
  assert.equal(report({ class: "completed", masterRunId: "run-other", result: "- 없음" }), undefined);
  assert.equal(report({ class: "completed", startedAt: "2019-12-31T12:00:00Z", result: "- 없음" }), undefined);
  assert.equal(report({ class: "completed" }), undefined);
  assert.deepEqual(report({ mode: "human", class: "cross-stop" }),
    { version: 1, workId: "ORD-1", round: 2, attempt: 1, host: "codex", state: "stopped", reason: "cross-stop" });
});

test("실행 중 관측과 종료 기록 누락, 재시도 가능한 오류를 구분한다", () => {
  const pending = { startedAt: new Date().toISOString(), endedAt: undefined };
  assert.equal(report(pending, false)?.state, "running");
  assert.equal(report(pending)?.state, "interrupted");
  assert.equal(report({ class: "cross-config-error" })?.state, "failed");
});
