import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { updateTaskRef } from "../agent/master/taskBranch";
import { createRepo, gitFixture, removeRepo } from "./repoFixture";

function fixture(t: TestContext) {
  const root = createRepo("task-ref-");
  t.after(() => removeRepo(root));
  const git = (...args: string[]) => gitFixture(root, ...args);
  const commit = (name: string) => {
    git("commit", "--allow-empty", "-qm", name);
    return git("rev-parse", "HEAD");
  };
  const a = commit("a"), b = commit("b");
  return { root, git, a, b };
}

test("task ref 생성·전진·재확인은 HEAD와 작업 트리를 유지한다", t => {
  const { root, git, a, b } = fixture(t);
  assert.throws(() => updateTaskRef(root, "T-1", a, true), { code: "invalid-state" });
  assert.equal(git("branch", "--list", "task/*"), "");
  assert.deepEqual(updateTaskRef(root, "T-1", a), { branch: "task/T-1", commit: a });
  updateTaskRef(root, "T-1", a, true);
  updateTaskRef(root, "T-1", a);
  updateTaskRef(root, "T-1", b);
  assert.equal(git("rev-parse", "task/T-1"), b);
  assert.equal(git("branch", "--show-current"), "master");
  assert.equal(git("status", "--porcelain"), "");
  assert.throws(() => updateTaskRef(root, "T-1", a), { code: "conflict" });
  assert.equal(git("rev-parse", "task/T-1"), b);
});

test("갈라진 브랜치·체크아웃·심볼릭 ref를 변경하지 않는다", t => {
  const { root, git, a, b } = fixture(t);
  git("switch", "-qc", "task/T-2", a);
  assert.throws(() => updateTaskRef(root, "T-2", b), { code: "conflict" });
  assert.equal(git("rev-parse", "HEAD"), a);
  git("commit", "--allow-empty", "-qm", "diverged");
  const old = git("rev-parse", "HEAD");
  git("switch", "-q", "master");
  assert.throws(() => updateTaskRef(root, "T-2", b), { code: "conflict" });
  assert.equal(git("rev-parse", "task/T-2"), old);
  git("symbolic-ref", "refs/heads/task/alias", "refs/heads/master");
  assert.throws(() => updateTaskRef(root, "alias", a), { code: "conflict" });
  assert.equal(git("rev-parse", "master"), b);
});

test("잘못된 ref·축약 또는 존재하지 않는 커밋은 거부한다", t => {
  const { root, git, b } = fixture(t);
  for (const name of ["../main", "T.lock", "T..2", "A/B", "A.", "X".repeat(65)]) {
    assert.throws(() => updateTaskRef(root, name, b), { code: "invalid-request" });
  }
  for (const oid of [b.slice(0, 7), "f".repeat(40), git("rev-parse", "HEAD^{tree}")]) {
    assert.throws(() => updateTaskRef(root, "T", oid), { code: "invalid-state" });
  }
  assert.equal(git("branch", "--list", "task/*"), "");
});
