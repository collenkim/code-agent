import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { preparePlanningWorkerDocuments } from "../agent/planningWorkerDocuments";
import type { Work } from "../agent/work";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "planning-worker-docs-"));
  t.after(() => {
    const delta = relative(tmpdir(), root);
    assert.ok(delta && !isAbsolute(delta) && delta !== ".." && !delta.startsWith(".." + sep));
    rmSync(root, { recursive: true, force: true });
  });
  const spec = "## 요구 내용\n- [REQ-7] 본인 주문을 취소한다.\n## 완료 조건\n- [DONE-4] 취소 상태를 반환한다.\n## 제약\n- [CON-12] 권한 거부 시 주문을 보존한다.\n";
  writeFileSync(join(root, "requirement.md"), spec);
  const work = { repoRoot: root, active: { id: "DOC-1", phase: "analysis", planningVersion: 1, spec: "requirement.md" },
    manifest: {}, order: {}, stages: [] } as unknown as Work;
  const content = "# 요구\n\n## R1 · 취소\n근거: \"본인 주문을 취소한다.\"\n근거: \"취소 상태를 반환한다.\"\n\n## R2 · 보존\n근거: \"권한 거부 시 주문을 보존한다.\"\n\n## 가정\n- 없음\n";
  const projection = { schema: "agent-planning.work-documents", schemaVersion: 1, phase: "requirements", status: "ready", documents: [{ file: "01-requirements.md", content }] };
  return { root, work, projection, spec };
}

test("요구 개정의 REQ·DONE·CON 번호를 그대로 연결하며 문서와 상태를 쓰지 않는다", t => {
  const f = fixture(t), before = structuredClone(f.work), original = structuredClone(f.projection);
  const result = preparePlanningWorkerDocuments(f.work, "analysis", f.projection);
  assert.equal(result.status, "ready", result.problems.join("\n"));
  assert.match(result.documents[0].content, /출처: REQ-7, DONE-4/);
  assert.match(result.documents[0].content, /출처: CON-12/);
  assert.equal(result.documents[0].path, "doc/work/DOC-1/01-requirements.md");
  assert.deepEqual(f.work, before); assert.deepEqual(f.projection, original);
  assert.deepEqual(readdirSync(f.root), ["requirement.md"]);
  assert.equal(readFileSync(join(f.root, "requirement.md"), "utf8"), f.spec);
  assert.match(result.sourceDocumentsHash, /^[a-f0-9]{64}$/);
  assert.match(result.preparedDocumentsHash!, /^[a-f0-9]{64}$/);
});

test("인용 누락·위조·잘못 지정한 출처를 자동 보정하지 않는다", t => {
  for (const change of [
    (text: string) => text.replace('근거: "취소 상태를 반환한다."', ""),
    (text: string) => text.replace("본인 주문을 취소한다.", "관리자 주문을 취소한다."),
    (text: string) => text.replace("## R1 · 취소", "## R1 · 취소\n출처: REQ-999"),
  ]) {
    const f = fixture(t); f.projection.documents[0].content = change(f.projection.documents[0].content);
    const result = preparePlanningWorkerDocuments(f.work, "analysis", f.projection);
    assert.equal(result.status, "blocked"); assert.deepEqual(result.documents, []);
    assert.match(result.problems.join("\n"), /REQ-TRACE/);
  }
});

test("대기 상태·다른 단계·출력 누락·중복·경로 이탈을 거부한다", t => {
  for (const change of [
    (value: ReturnType<typeof fixture>["projection"]) => { value.status = "needs-decision"; },
    (value: ReturnType<typeof fixture>["projection"]) => { value.phase = "plan"; },
    (value: ReturnType<typeof fixture>["projection"]) => { value.documents = []; },
    (value: ReturnType<typeof fixture>["projection"]) => { value.documents.push(value.documents[0]); },
    (value: ReturnType<typeof fixture>["projection"]) => { value.documents[0].file = "../requirement.md"; },
  ]) {
    const f = fixture(t); change(f.projection);
    const result = preparePlanningWorkerDocuments(f.work, "analysis", f.projection);
    assert.equal(result.status, "blocked"); assert.deepEqual(result.documents, []);
    assert.deepEqual(readdirSync(f.root), ["requirement.md"]);
  }
});

test("근거 없는 TODO는 기존 문서 게이트에서 계속 거부한다", t => {
  const f = fixture(t); f.projection.documents[0].content += "\nTODO: 설계 판단\n";
  const result = preparePlanningWorkerDocuments(f.work, "analysis", f.projection);
  assert.equal(result.status, "blocked"); assert.match(result.problems.join("\n"), /DOC-PENDING/);
});
