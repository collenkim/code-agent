import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { executePlanningWorker, finishPlanningWorker } from "../agent/planningWorker";
import { loadPlanning, planningFile, runView, taskCurrent } from "../agent/planningState";
import { mutatePlanning } from "../agent/planning";
import { writeAtomic } from "../core/atomic";
import { fixture, planFixture } from "./planningWorkerFixture";
import { failureHint } from "../agent/failureHint";

for (const kind of ["codex", "claude"] as const) test(kind + ": 실제 planning CLI가 수신·출처 연결·문서 저장을 끝내며 재수신은 거부한다", t => {
  const f = fixture(t, "ready", kind);
  assert.equal(JSON.parse(f.run()).status, "completed");
  const attempt = f.current();
  assert.equal(attempt.worker!.delivery.status, "accepted"); assert.equal(attempt.worker!.status, "accepted");
  assert.ok(attempt.worker!.execution); assert.ok(attempt.worker!.draft); assert.ok(attempt.worker!.projection);
  const completed = loadPlanning(f.work);
  assert.equal(taskCurrent(f.work, completed, completed.tasks[0]), true);
  assert.match(readFileSync(join(f.root, "doc/work/WRK-1/01-requirements.md"), "utf8"), /출처: REQ-7/);
  assert.throws(() => f.run(), /현재 실행 중/);
  assert.equal(f.current().status, "completed");
});
for (const [mode, reason] of Object.entries({ stale: /입력이 바뀌/, snapshot: /artifact-hash-mismatch/, cancel: /현재 실행 중/, output: /출력 문서/, blocked: /DOC-PENDING/, injection: /질문 본문/, cas: /수신 제안/ })) test(mode + ": 잘못된 결과는 현재 문서를 반영하지 않는다", t => {
  const f = fixture(t, mode);
  assert.throws(() => f.run(), reason);
  assert.notEqual(f.current().worker!.delivery.status, "accepted");
  assert.equal(f.current().status, mode === "cancel" ? "cancelled" : "failed");
  const output = join(f.root, "doc/work/WRK-1/01-requirements.md");
  if (mode === "output") assert.equal(readFileSync(output, "utf8"), "다른 편집"); else assert.equal(existsSync(output), false);
  assert.equal(existsSync(join(f.root, "doc/work/WRK-1/questions.md")), false);
});
test("질문을 코드가 번호·출처와 함께 저장하고 needs-input으로 남긴다", t => {
  const f = fixture(t, "needs");
  assert.equal(JSON.parse(f.run()).status, "needs-input");
  const state = loadPlanning(f.work), result = state.tasks[0].attempts.at(-1)!.result!;
  assert.equal(result.questions[0].id, "Q1"); assert.equal(state.questionOrigins!.Q1, "analysis");
  assert.match(readFileSync(join(f.root, "doc/work/WRK-1/questions.md"), "utf8"), /\[Origin\]: analysis/);
  assert.equal(existsSync(join(f.root, "doc/work/WRK-1/01-requirements.md")), false);
});
test("쓰기 실패 뒤 수신 영수증은 한 번만 저장하고 동일 배정에서 문서를 복구한다", t => {
  const f = fixture(t);
  assert.throws(() => f.run((work, task, dispatch) => finishPlanningWorker(work, task, dispatch, () => { throw new Error("injected write failure"); })), /injected/);
  const pending = f.current(); assert.equal(pending.status, "running"); assert.equal(pending.worker!.status, "applying");
  assert.equal(pending.worker!.delivery.status, "accepted");
  const receipt = pending.worker!.delivery.receipt;
  assert.match(failureHint(f.work)!, /code-agent planning worker recover analysis/);
  finishPlanningWorker(f.work, "analysis", pending.dispatchId);
  assert.equal(failureHint(f.work), undefined);
  assert.deepEqual(f.current().worker!.delivery.receipt, receipt); assert.equal(f.current().status, "completed");
});
test("이미 쓴 파일 뒤 상태 저장 실패도 복구하며 동시 편집은 덮어쓰지 않는다", t => {
  const f = fixture(t);
  assert.throws(() => f.run((work, task, dispatch) => finishPlanningWorker(work, task, dispatch, (path, content) => { writeAtomic(path, content); throw new Error("after write"); })), /after write/);
  const attempt = f.current(), file = join(f.root, "doc/work/WRK-1/01-requirements.md");
  const accepted = readFileSync(file, "utf8"); writeFileSync(file, "사용자 편집");
  assert.throws(() => finishPlanningWorker(f.work, "analysis", attempt.dispatchId), /문서가 수신 이후 변경/);
  assert.equal(readFileSync(file, "utf8"), "사용자 편집");
  writeFileSync(file, accepted); finishPlanningWorker(f.work, "analysis", attempt.dispatchId);
  assert.equal(f.current().status, "completed");
});
test("입력 변경·설정 변경·실행 파일 변조를 모델 실행 전에 거부한다", t => {
  for (const change of ["input", "config", "request"]) {
    const f = fixture(t);
    if (change === "input") writeFileSync(join(f.root, "requirement.md"), "다른 요구");
    if (change === "config") f.config.host.model = "changed-model";
    if (change === "request") writeFileSync(join(f.root, f.current().worker!.directory, "request.json"), "{}");
    assert.throws(() => f.run()); assert.equal(f.current().status, "failed");
  }
});
test("native 담당 종료 관찰만으로 외부 배정이 고아가 되지 않는다", t => {
  const f = fixture(t), attempt = f.current();
  mutatePlanning(f.work, state => state.agents.push({ id: "native", session: "session", type: "ca-analyst", startedAt: attempt.at, dispatchId: attempt.dispatchId, finished: true }));
  const state = loadPlanning(f.work);
  assert.notEqual(runView(state, state.tasks[0], attempt, Date.now() + 3600000).state, "orphaned");
});
test("실행 중 작업이 교체돼도 새 작업의 계획 상태를 만들거나 고치지 않는다", t => {
  const f = fixture(t), replacement = structuredClone(f.work); replacement.active.id = "WRK-2";
  assert.throws(() => executePlanningWorker(f.work, "analysis", f.config, () => replacement, () => f.config), /맥락이 바뀌/);
  assert.equal(f.current().status, "failed"); assert.equal(existsSync(planningFile(replacement)), false);
});
test("질문 파일 저장 뒤 실패해도 복구가 질문 번호·본문을 중복 추가하지 않는다", t => {
  const f = fixture(t, "needs");
  assert.throws(() => f.run((work, task, dispatch) => finishPlanningWorker(work, task, dispatch, (path, content) => { writeAtomic(path, content); throw new Error("after question"); })), /after question/);
  finishPlanningWorker(f.work, "analysis", f.current().dispatchId);
  const body = readFileSync(join(f.root, "doc/work/WRK-1/questions.md"), "utf8");
  assert.equal([...body.matchAll(/^## Q1\b/gm)].length, 1); assert.equal(loadPlanning(f.work).questionOrigins!.Q1, "analysis");
});
test("문서 반영 중 입력이 바뀌면 완료 기록을 저장하지 않는다", t => {
  const f = fixture(t), spec = readFileSync(join(f.root, "requirement.md"), "utf8");
  assert.throws(() => f.run((work, task, dispatch) => finishPlanningWorker(work, task, dispatch, (path, content) => {
    writeAtomic(path, content); writeFileSync(join(f.root, "requirement.md"), spec + "changed");
  })), /입력이 바뀌/);
  assert.equal(f.current().status, "running"); assert.equal(f.current().worker!.status, "applying");
  writeFileSync(join(f.root, "requirement.md"), spec);
  finishPlanningWorker(f.work, "analysis", f.current().dispatchId); assert.equal(f.current().status, "completed");
});
test("공백뿐인 요구·설계는 모델 실행과 계획 쓰기 없이 각각 근거를 요청한다", t => {
  const f = fixture(t, "blank", "codex", true);
  assert.equal(JSON.parse(f.run()).status, "needs-input");
  const attempt = f.current();
  assert.equal(attempt.worker!.execution == null, true);
  assert.deepEqual(attempt.result!.questions.map(q => q.question.split(" ")[0]), ["requirements", "design"]);
  for (const path of f.record.task.outputs) assert.equal(existsSync(join(f.root, path)), false);
});

test("설계·계획이 검증된 선행 초안을 이어받고 다중 문서 중단을 복구한다", t => {
  const { f, start, run } = planFixture(t);
  const plan = start();
  run();
  assert.equal(plan().status, "completed"); assert.equal(plan().result!.artifacts.length, 2);
  assert.ok(plan().worker!.request.artifacts.some(item => item.kind === "design" && item.path.endsWith("design.draft.json")));
  assert.equal(existsSync(join(f.root, ".code-agent/approval.json")), false);
});

for (const scenario of ["중복 소유", "의존 순서 역전", "정상"] as const) {
  test("공유 TC 계획 수신 · " + scenario, t => {
    const { f, draft, start, run } = planFixture(t);
    const { files, tasks } = draft.plan;
    const path = scenario === "중복 소유" ? files[0].path : "src/owner.ts";
    if (scenario !== "중복 소유") files.push({ ...files[0], path, operation: "create", purpose: "소유권 확인" });
    tasks.push({ ...tasks[0], id: "T2", title: "소유권 확인", files: [path], dependsOn: ["T1"] });
    draft.testCases[0].tasks.push("T2");
    if (scenario === "의존 순서 역전") tasks.reverse();
    const plan = start();
    if (scenario !== "정상") {
      const reason = scenario === "중복 소유" ? "파일 소유 중복" : "선행 작업 순서 역전";
      assert.throws(run, { message: "외부 계획 실행 실패: planning-reference-invalid · T2 " + reason });
      assert.ok(failureHint(f.work)?.includes("T2 " + reason));
      assert.match(failureHint(f.work)!, /code-agent planning advance/);
      assert.equal(plan().status, "failed");
      assert.equal(plan().worker!.delivery.receipt, null);
      for (const file of ["plan.json", "07-test-spec.md"]) assert.equal(existsSync(join(f.root, "doc/work/WRK-1", file)), false);
      return;
    }
    const received = JSON.parse(run());
    assert.equal(received.status, "completed");
    const saved = plan().worker!;
    assert.equal(saved.delivery.status, "accepted");
    assert.ok(saved.reviewQuestions?.some(q => q.category === "failure" && q.question.includes("권한이 없는")));
    assert.deepEqual(received.reviewQuestions, saved.reviewQuestions);
    assert.equal(received.reviewQuestionsTruncated, false);
    assert.deepEqual(JSON.parse(readFileSync(join(f.root, "doc/work/WRK-1/plan.json"), "utf8")).tasks.map((task: {files: string[]}) => task.files), [["src/order.ts"], ["src/owner.ts"]]);
    assert.deepEqual((saved.draft as typeof draft).testCases[0].tasks, ["T1", "T2"]);
  });
}
