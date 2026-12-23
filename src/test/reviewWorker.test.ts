import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { next, requireValidatable } from "../agent/commands";
import { repo } from "./stageFixture";
import { gitFixture } from "./repoFixture";
import { workerInputsCurrent } from "../agent/reviewWorkerState";
import { loadWork } from "../agent/work";
import { readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { reviewProblems } from "../agent/review";
import { runReviewWorker } from "../agent/reviewWorker";
import { captureReviewInput } from "../agent/reviewWorkerInput";
import { withCaller } from "./reviewFixture";
import { current, home, setup, skip } from "./reviewWorkerFixture";

test("실제 worker CLI의 수신 영수증과 no-findings만 리뷰 게이트를 연다", { skip }, async () => {
  await setup();
  runReviewWorker(repo);
  const run = current().reviewers!.at(-1)!;
  assert.equal(run.worker!.status, "accepted");
  assert.equal(run.worker!.delivery.status, "accepted");
  assert.equal(run.result, "- 없음");
  assert.ok(run.worker!.execution);
  assert.throws(() => runReviewWorker(repo), /완료되거나 실행 중/);
  assert.deepEqual(reviewProblems(loadWork(repo)!), []);
  assert.doesNotThrow(() => next(repo));
});
for (const mode of ["finding", "advisory"]) test(mode + " 지적은 기존 열린 지적으로 반영된다", { skip }, async () => {
  await setup(mode); runReviewWorker(repo);
  const finding = current().reviewers!.at(-1)!.worker!.references!.findings[0];
  assert.equal(finding.id, "F-model");
  assert.equal(finding.reviewId, "F1");
  assert.deepEqual(finding.criterionIds, ["AC-R1-1"]);
  assert.equal(finding.locations[0].startLine, 1);
  assert.equal(finding.locations[0].artifactId, "code-1");
  assert.match(current().reviewers!.at(-1)!.result!, /\| F1 \|.+계획 안.+열림/);
  assert.throws(() => next(repo), /열린 지적/);
});
test("needs-context 질문은 게이트를 막고 같은 입력 재호출을 거부한다", { skip }, async () => {
  await setup("needs"); runReviewWorker(repo);
  const worker = current().reviewers!.at(-1)!.worker!;
  assert.equal(worker.status, "needs-context");
  assert.ok(worker.result!.questions.length);
  assert.deepEqual(worker.references!.questions[0].criterionIds, ["AC-R1-1"]);
  assert.throws(() => next(repo), /추가 근거/);
  assert.throws(() => runReviewWorker(repo), /입력을 먼저 보완/);
});
test("현재 질문에 결속된 추적 파일만 보강하고 원본이 바뀌면 무효화한다", { skip }, async () => {
  writeFileSync(join(repo, "caller.ts"), "export const caller = true;");
  gitFixture(repo, "add", "caller.ts");
  await setup("needs");
  runReviewWorker(repo);
  const prior = current().reviewers!.at(-1)!.worker!;
  const file = join(home, "review-context-" + prior.dispatchId + ".json");
  const configure = (path: string, questionId = prior.result!.questions[0].id) =>
    writeFileSync(file, JSON.stringify({ projectId: prior.request.projectId, files: [{ path, questionId, reason: "호출자 확인" }] }));
  configure("caller.ts", "unknown");
  assert.throws(() => runReviewWorker(repo), /질문과 배정/);
  configure("../caller.ts");
  assert.throws(() => runReviewWorker(repo), /숨김 경로/);
  configure("caller.ts");
  runReviewWorker(repo);
  const record = current().reviewers!.at(-1)!.worker!;
  assert.equal(record.artifactPaths["supplement-1"], "caller.ts");
  const work = loadWork(repo)!;
  assert.equal(work.plan!.files.some(file => file.path === "caller.ts"), false);
  assert.equal(workerInputsCurrent(work, record), true);
  writeFileSync(join(repo, "caller.ts"), "export const caller = false;");
  assert.equal(workerInputsCurrent(work, record), false);
});

test("수락 기준과 실제 TC 증거를 연결하며 입력에 없는 실행 권한은 받지 않는다", { skip }, async () => {
  await setup();
  const input = captureReviewInput(requireValidatable(repo, "review"), current(), randomUUID(), 1);
  const report = JSON.parse(readFileSync(join(repo, input.directory, "inputs/verification.txt"), "utf8"));
  assert.deepEqual(report.checks.map((check: any) => check.criterionIds), [["AC-R1-1"], ["AC-R2-1"]]);
  assert.ok(report.checks.every((check: any) => check.status === "PASS" && check.command && check.summary.includes("TC-")));
  const shared = JSON.parse(readFileSync(join(repo, input.directory, "inputs/review-context.txt"), "utf8"));
  assert.ok(shared.runs.length);
  for (const check of report.checks) {
    const summary = JSON.parse(check.summary);
    assert.equal(summary.runs, undefined);
    assert.deepEqual(summary.runIds, shared.runs.map((entry: { id: string }) => entry.id));
  }
  const config = JSON.parse(readFileSync(join(home, "agent-review.json"), "utf8"));
  config.host.executable = join(repo, "host.mjs"); writeFileSync(config.host.executable, "");
  writeFileSync(join(home, "agent-review.json"), JSON.stringify(config));
  assert.throws(() => runReviewWorker(repo), /프로젝트 밖/);
});
test("Claude 실행 기록도 현재 리뷰에 연결된다", { skip }, async () => {
  await setup("pass", "claude"); runReviewWorker(repo);
  assert.equal((current().reviewers!.at(-1)!.worker!.execution as any).host, "claude");
  assert.deepEqual(reviewProblems(loadWork(repo)!), []);
});
test("외부 리뷰도 다른 호스트의 교차 검증을 대체하지 않는다", { skip }, async () => {
  await setup();
  writeFileSync(join(repo, ".code-agent/execution.json"), JSON.stringify({ version: 1, mode: "both", main: "codex" }));
  withCaller("claude", () => assert.throws(() => runReviewWorker(repo), /현재 메인 호스트와 같은/));
  withCaller("codex", () => runReviewWorker(repo));
  assert.ok(reviewProblems(loadWork(repo)!).some(problem => problem.includes("교차 리뷰가 필요")));
});
