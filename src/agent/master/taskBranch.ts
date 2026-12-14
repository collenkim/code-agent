import { spawnSync } from "node:child_process";
import { APPROVALS_DIR } from "../../core/approval";
import { ControlError, plain } from "./protocol";
import { readRun, readWorkBinding } from "./store";

const identifier = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function git(root: string, args: string[], allowed = [0]) {
  const result = spawnSync("git", ["--no-replace-objects", ...args], {
    cwd: root, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15_000,
  });
  if (result.error || result.status === null || !allowed.includes(result.status)) {
    throw new ControlError("invalid-state", "Git 명령을 완료할 수 없습니다: " + args[0]);
  }
  return { status: result.status, text: result.stdout.trim() };
}

/** 부모에서 이어받은 옛 영수증이나 다른 작업의 커밋으로 새 브랜치를 만들지 않는다. */
function requireDelivery(root: string, controller: string, workId: string, commit: string): void {
  const work = readWorkBinding(root, workId);
  if (!work || work.workId !== workId || work.controller !== controller) {
    throw new ControlError("scope-exceeded", "제어자에게 연결된 작업이 아닙니다");
  }
  const path = APPROVALS_DIR + "/" + workId + "/consents.jsonl";
  const parents = git(root, ["rev-list", "--parents", "-n", "1", commit]).text.split(" ");
  if (parents.length !== 2 || parents[0] !== commit ||
      git(root, ["diff-tree", "--no-commit-id", "--name-only", "-r", commit, "--", path]).text !== path) {
    throw new ControlError("invalid-state", "이 작업의 반영 영수증을 기록한 단일 커밋이 필요합니다");
  }
  const raw = git(root, ["cat-file", "blob", commit + ":" + path]).text;
  let rows: unknown[];
  try { rows = raw.split(/\r?\n/).map(line => JSON.parse(line)); }
  catch { throw new ControlError("invalid-state", "반영 영수증 형식이 올바르지 않습니다"); }
  const receipts = rows.filter(plain).filter(row => row.action === "deliver" && row.status === "this-commit");
  const receipt = receipts[0], session = receipt?.preparedSession;
  const observed = Array.isArray(receipt?.observed) && receipt.observed.some(entry =>
    plain(entry) && Array.isArray(entry.choices) && entry.choices.length > 0);
  const delegated = receipt?.channel === "master-delegation" && plain(receipt.delegation) &&
    receipt.delegation.controller === controller && receipt.delegation.verdict === "approve" &&
    typeof receipt.delegation.decisionId === "string" && receipt.delegation.decisionId.length > 0 &&
    Array.isArray(receipt.observed) && receipt.observed.length === 0;
  if (!rows.every(plain) || receipts.length !== 1 || typeof receipt.id !== "string" || !receipt.id ||
      !(receipt.channel === "master-delegation" ? delegated : observed) ||
      !plain(session) || typeof session.id !== "string" || !session.id || !work.runs.some(id => {
        if (!/^run-[A-Za-z0-9-]+$/.test(id)) return false;
        const run = readRun(root, id);
        return run && run.runId === id && run.controller === controller && run.sessionId === session.id &&
          (run.hostProfile?.kind ?? "claude") === session.host;
      })) {
    throw new ControlError("invalid-state", "작업 실행 세션과 반영 영수증이 일치하지 않습니다");
  }
}

/** CONTROL_LOCK 안에서 호출한다. 외부 Git 변경과는 이전 OID를 지정한 update-ref로 경합을 검사한다. */
export function taskBranch(root: string, payload: Record<string, unknown>, controller: string, observeOnly = false) {
  const { taskNumber, workId, commit } = payload;
  if (Object.keys(payload).length !== 3 || typeof taskNumber !== "string" || typeof workId !== "string" || !identifier.test(workId) ||
      typeof commit !== "string" || !objectId.test(commit)) {
    throw new ControlError("invalid-request", "TASK 번호·작업 ID·전체 커밋 해시가 필요합니다");
  }
  requireDelivery(root, controller, workId, commit);
  return { ...updateTaskRef(root, taskNumber, commit, observeOnly), workId };
}

/** 승인된 반영을 확인한 뒤에만 로컬 ref를 갱신한다. */
export function updateTaskRef(root: string, taskNumber: string, commit: string, observeOnly = false) {
  const branch = "task/" + taskNumber, ref = "refs/heads/" + branch;
  if (!identifier.test(taskNumber) || git(root, ["check-ref-format", ref], [0, 1]).status) throw new ControlError("invalid-request", "사용할 수 없는 TASK 브랜치 이름입니다");
  if (!objectId.test(commit) || git(root, ["rev-parse", "--verify", commit + "^{commit}"]).text !== commit) {
    throw new ControlError("invalid-state", "전체 커밋 해시가 일치하지 않습니다");
  }
  const refs = git(root, ["for-each-ref", "--ignore-case", "--format=%(refname) %(objectname)", ref]).text;
  if (git(root, ["symbolic-ref", "-q", ref], [0, 1]).status === 0 || (refs && (refs.includes("\n") || !refs.startsWith(ref + " ")))) {
    throw new ControlError("conflict", "기존 참조 이름 또는 심볼릭 참조와 충돌합니다");
  }
  const old = refs ? refs.split(" ")[1] : "0".repeat(commit.length);
  const result = { branch, commit };
  if (old === commit) return result;
  if (observeOnly) throw new ControlError("invalid-state", "중단된 요청의 반영을 확인할 수 없습니다. 새 commandId로 요청하세요");
  const inUse = git(root, ["worktree", "list", "--porcelain", "-z"]).text.split("\0").includes("branch " + ref);
  if (inUse || (refs && git(root, ["merge-base", "--is-ancestor", old, commit], [0, 1]).status)) {
    throw new ControlError("conflict", "체크아웃한 브랜치 또는 fast-forward할 수 없는 브랜치입니다");
  }
  if (git(root, ["update-ref", "--no-deref", ref, commit, old], [0, 1, 128]).status) {
    throw new ControlError("conflict", "브랜치가 변경되었거나 잠겨 있습니다. 현재 참조를 확인하세요");
  }
  return result;
}
