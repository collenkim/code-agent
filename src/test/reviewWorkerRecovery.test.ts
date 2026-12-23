import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { next, requireValidatable } from "../agent/commands";
import { ORDER, repo } from "./stageFixture";
import { loadWork } from "../agent/work";
import { readFileSync, writeFileSync } from "node:fs";
import { openRound, reviewDocFile, reviewProblems } from "../agent/review";
import { loadEvidence, saveEvidence, renderValidationDoc, validationDocFile } from "../agent/evidence";
import { runReviewWorker, settleReviewWorker } from "../agent/reviewWorker";
import { current, setup, skip } from "./reviewWorkerFixture";

for (const mode of ["stale", "snapshot", "cancel", "superseded"]) test(mode + " 응답은 완료·영수증을 기록하지 않는다", { skip }, async () => {
  await setup(mode);
  assert.throws(() => runReviewWorker(repo));
  const run = current().reviewers!.at(-1)!;
  assert.equal(run.result, undefined);
  assert.equal(run.worker!.delivery.receipt, null);
  assert.equal(run.worker!.status, mode === "cancel" ? "cancelled" : "failed");
});
test("외부 배정을 native hook으로 완료할 수 없다", { skip }, async () => {
  await setup("hook"); runReviewWorker(repo);
  assert.equal(current().reviewers!.length, 1);
  assert.equal(current().reviewers![0].worker!.status, "accepted");
});
test("저장된 수신 결과로 문서를 복원하고 변조된 문서는 게이트를 막는다", { skip }, async () => {
  await setup(); runReviewWorker(repo);
  const worker = current().reviewers!.at(-1)!.worker!;
  const path = join(repo, reviewDocFile("ORD-1"));
  writeFileSync(path, "# broken\n");
  assert.throws(() => next(repo), /관찰된|회차 구역|지적/);
  settleReviewWorker(repo, "recover", worker.dispatchId);
  assert.deepEqual(reviewProblems(loadWork(repo)!), []);
  assert.throws(() => settleReviewWorker(repo, "cancel", worker.dispatchId), /실행 중인/);
});
test("지적의 코드 두 곳과 실행 한 건은 같은 영수증으로 리뷰 문서를 복원해도 유지된다", { skip }, async () => {
  await setup("multiple");
  runReviewWorker(repo);
  const worker = current().reviewers![0].worker!;
  const finding = worker.references!.findings[0];
  assert.deepEqual(finding.criterionIds, ["AC-R1-1"]);
  assert.equal(finding.reviewId, "F1");
  assert.deepEqual(finding.locations, [
    { artifactId: "code-1", path: ORDER + "/domain/Order.java", startLine: 1, endLine: 1 },
    { artifactId: "code-2", path: ORDER + "/repository/OrderRepository.java", startLine: 1, endLine: 1 },
    { artifactId: "verification", path: ".code-agent/work/ORD-1/order.verify.json", checkId: "TC-1" },
  ]);
  const path = join(repo, reviewDocFile("ORD-1"));
  const original = readFileSync(path, "utf8");
  assert.match(original, /\| F1 \|.+계획 안.+열림/);
  writeFileSync(path, original.replace("누락된 조건", "변경된 내용"));
  assert.notEqual(readFileSync(path, "utf8"), original);
  settleReviewWorker(repo, "recover", worker.dispatchId);
  assert.equal(readFileSync(path, "utf8"), original);
  const runs = current().reviewers!;
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0].worker!.delivery.receipt, worker.delivery.receipt);
  assert.deepEqual(runs[0].worker!.references, worker.references);
  assert.throws(() => next(repo), /열린 지적/);
});

test("통합 실행 추가는 리뷰를 보존하고 check/test 변경은 새 회차를 요구한다", { skip }, async () => {
  await setup(); runReviewWorker(repo);
  const evidence = loadEvidence(repo, "ORD-1", "order")!;
  evidence.runs.push({ ...evidence.runs.at(-1)!, phase: "integrate" });
  saveEvidence(repo, evidence);
  assert.deepEqual(reviewProblems(loadWork(repo)!), []);
  evidence.runs[0].tail += " updated";
  saveEvidence(repo, evidence);
  assert.ok(reviewProblems(loadWork(repo)!).some(problem => problem.includes("입력 또는 검증 기록")));
  writeFileSync(join(repo, validationDocFile("ORD-1")), renderValidationDoc(loadWork(repo)!, evidence));
  openRound(requireValidatable(repo, "review"));
  assert.equal(current().round, 2);
});
test("영수증 저장 후 문서 쓰기 실패를 재실행 없이 복원한다", { skip }, async t => {
  await setup();
  const atomic = require("../core/atomic") as typeof import("../core/atomic");
  const original = atomic.writeAtomic;
  const mocked = t.mock.method(atomic, "writeAtomic", (path: string, content: string) => {
    if (path.endsWith("09-review.md") && current().reviewers?.at(-1)?.worker?.status === "accepted") throw new Error("synthetic-document-write-failure");
    return original(path, content);
  });
  assert.throws(() => runReviewWorker(repo), /synthetic-document-write-failure/);
  mocked.mock.restore();
  const record = current().reviewers!.at(-1)!.worker!;
  assert.equal(record.delivery.status, "accepted");
  assert.ok(reviewProblems(loadWork(repo)!).length);
  settleReviewWorker(repo, "recover", record.dispatchId);
  assert.deepEqual(reviewProblems(loadWork(repo)!), []);
  assert.equal(current().reviewers!.length, 1);
});
test("master 인계 시도 변경은 이전 외부 리뷰를 무효화한다", { skip }, async () => {
  await setup();
  const store = require("../agent/master/store") as typeof import("../agent/master/store");
  store.writeWorkBinding(repo, { workId: "ORD-1", links: { missionId: "mission", taskId: "task", attemptId: "attempt", planVersion: "1" }, boundAt: new Date().toISOString(), runId: "run", controller: "controller", runs: ["run"] });
  runReviewWorker(repo);
  assert.deepEqual(current().reviewers!.at(-1)!.worker!.request.binding.upstream, { missionId: "mission", taskId: "task", attemptId: "attempt", planVersion: 1 });
  const binding = store.readWorkBinding(repo, "ORD-1")!; binding.links.attemptId = "changed"; store.writeWorkBinding(repo, binding);
  assert.ok(reviewProblems(loadWork(repo)!).length);
});
