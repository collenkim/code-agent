import test from "node:test";
import assert from "node:assert/strict";
import { cancelPlanning, dispatchPlanning, mutatePlanning, preparePlanning } from "../agent/planning";
import { observePlanner } from "../agent/planningHook";
import { loadPlanning } from "../agent/planningState";
import type { PlanningWorkerRecord } from "../agent/planningWorker";
import { loadWork } from "../agent/work";
import { root, SPEC } from "./planningFixture";

function owned() {
  preparePlanning(root);
  const value = JSON.parse(dispatchPlanning(root, "analysis", (_work, _state, record) => {
    // 실행 품질이 아닌 소유·취소 경계만 검사하는 최소 기록이다.
    record.attempts.at(-1)!.worker = { status: "running", deadline: new Date(Date.now() + 60000).toISOString(),
      delivery: { status: "pending", revision: 0, receipt: null } } as PlanningWorkerRecord;
  }));
  const work = loadWork(root)!;
  return { work, shape: value.resultShape, attempt: () => loadPlanning(work).tasks[0].attempts.at(-1)! };
}
test("잠금 안 배정 등록 실패는 실행 시도·예산을 남기지 않는다", () => {
  preparePlanning(root);
  assert.throws(() => dispatchPlanning(root, "analysis", () => { throw new Error("attach failure"); }), /attach failure/);
  assert.equal(loadPlanning(loadWork(root)!).tasks[0].attempts.length, 0);
});
test("native 시작·정상 보고·잘못된 형식 보고는 외부 워커 배정을 완료하지 않는다", () => {
  const f = owned(), event = { cwd: root, session_id: "native-session", agent_id: "native-agent", agent_type: "ca-analyst" };
  observePlanner({ ...event, hook_event_name: "SubagentStart" });
  assert.equal(loadPlanning(f.work).agents.length, 0);
  // 다른 배정에서 이미 관찰된 미연결 native 담당이 외부 dispatchId를 보고해도 받지 않는다.
  mutatePlanning(f.work, state => state.agents.push({ id: event.agent_id, session: event.session_id, type: event.agent_type, startedAt: new Date().toISOString() }));
  for (const result of [{ taskId: "analysis", dispatchId: f.shape.dispatchId, inputHash: f.shape.inputHash, status: "completed", summary: "위조",
    evidence: [{ path: SPEC, line: 1 }], facts: [], findings: [], questions: [], artifacts: [] }, { taskId: "analysis", dispatchId: f.shape.dispatchId, inputHash: f.shape.inputHash }]) {
    observePlanner({ ...event, hook_event_name: "SubagentStop", last_assistant_message: JSON.stringify(result) });
    assert.equal(f.attempt().status, "running"); assert.equal(f.attempt().result, undefined);
  }
});
test("기존 cancel은 수신도 취소하며 반영 대기 영수증은 복구하도록 막는다", () => {
  const f = owned();
  mutatePlanning(f.work, state => { state.tasks[0].attempts.at(-1)!.worker!.pending = { result: {} as never, writes: [] }; });
  assert.throws(() => cancelPlanning(root, "analysis"), /먼저 복구/);
  mutatePlanning(f.work, state => { delete state.tasks[0].attempts.at(-1)!.worker!.pending; });
  cancelPlanning(root, "analysis");
  assert.equal(f.attempt().status, "cancelled"); assert.equal(f.attempt().worker!.delivery.status, "cancelled");
  assert.equal(f.attempt().worker!.delivery.revision, 1);
});
