import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { currentInteractions } from "../agent/interactions";
import { applyConsent, loadConsent, observeConsent, prepareConsent } from "../agent/consent";
import { deliveryPaths } from "../agent/deliver";
import { loadActive } from "../agent/layout";
import { loadWork } from "../agent/work";
import { CONSENT_WORK_ID, DEFER_CONSENT, confirmationText, consentEvent, gitFixture, observeConsentFixture, prepareConsentFixture, prepareDeliveryFixture, writeFixture } from "./consentFixture";
import { root } from "./consentLifecycleFixture";

import "./consentLifecycleFixture";
test("deliver: commits approved docs and validated work once, preserving unrelated staged evidence", async () => {
  await prepareDeliveryFixture(root);
  const unrelated = ".code-agent/work/OTHER-1/other.verify.json";
  writeFixture(root, unrelated, '{"work":"OTHER-1","unrelated":true}\n');
  gitFixture(root, "add", "--", unrelated);
  const staged = gitFixture(root, "ls-files", "--stage", "--", unrelated);
  const docsLedger = ".code-agent/approvals/docs.jsonl";
  const approvedDocs = readFileSync(join(root, docsLedger), "utf8");
  const paths = deliveryPaths(loadWork(root)!);
  assert.ok(paths.includes(docsLedger));
  assert.ok(!paths.includes(unrelated));
  const before = gitFixture(root, "rev-parse", "HEAD");
  const fixture = prepareConsentFixture(root, { action: "deliver" });
  assert.ok(confirmationText(fixture).includes(docsLedger), "final confirmation shows the docs ledger it will commit");
  assert.equal(gitFixture(root, "rev-parse", "HEAD"), before);
  observeConsentFixture(fixture);
  assert.equal(gitFixture(root, "rev-parse", "HEAD"), before);
  const result = applyConsent(root, fixture.id);
  const commit = gitFixture(root, "rev-parse", "HEAD");
  assert.notEqual(commit, before);
  assert.equal(gitFixture(root, "rev-list", "--count", `${before}..HEAD`), "1");
  assert.equal(loadActive(root), undefined);
  const files = gitFixture(root, "show", "--format=", "--name-only", "HEAD");
  for (const file of ["src/value.js", "tests/value.test.js", `doc/work/${CONSENT_WORK_ID}/10-pr.md`, docsLedger]) assert.ok(files.split(/\r?\n/).includes(file));
  assert.equal(gitFixture(root, "show", `HEAD:${docsLedger}`), approvedDocs.trim());
  assert.ok(!files.split(/\r?\n/).includes(unrelated));
  assert.equal(gitFixture(root, "ls-files", "--stage", "--", unrelated), staged);
  assert.equal(gitFixture(root, "diff", "--cached", "--name-only"), unrelated);
  assert.doesNotMatch(files, /\.code-agent\/consents\//);
  assert.equal(applyConsent(root, fixture.id), result);
  assert.equal(gitFixture(root, "rev-parse", "HEAD"), commit);
});

test("deliver: 작업 경험·발견 기록은 반영 커밋에 들어가고, 남은 초안(걸린 비밀 값이 있을 수 있다)은 빠진다", async () => {
  await prepareDeliveryFixture(root);
  const work = `doc/work/${CONSENT_WORK_ID}`;
  writeFixture(root, `${work}/experience.md`, `# ${CONSENT_WORK_ID} 작업 경험\n`);
  writeFixture(root, `.code-agent/work/${CONSENT_WORK_ID}/findings.json`, `{"version":1,"id":"${CONSENT_WORK_ID}","findings":[]}\n`);
  writeFixture(root, `${work}/experience.draft.json`, '{"environment":"DB_PASSWORD=hunter2secret"}\n');
  writeFixture(root, `${work}/finding.draft.json`, "{}\n");
  const fixture = prepareConsentFixture(root, { action: "deliver" });
  observeConsentFixture(fixture);
  applyConsent(root, fixture.id);
  const files = gitFixture(root, "show", "--format=", "--name-only", "HEAD").split(/\r?\n/);
  assert.ok(files.includes(`${work}/experience.md`) && files.includes(`.code-agent/work/${CONSENT_WORK_ID}/findings.json`));
  assert.ok(!files.includes(`${work}/experience.draft.json`) && !files.includes(`${work}/finding.draft.json`));
  assert.ok(existsSync(join(root, `${work}/experience.draft.json`)), "초안을 지우지 않고 남긴다 — 커밋에만 넣지 않는다");
});

test("deliver: cancellation and changed code preserve HEAD, index and active work", async () => {
  await prepareDeliveryFixture(root);
  const before = gitFixture(root, "rev-parse", "HEAD");
  const cancelled = prepareConsentFixture(root, { action: "deliver" });
  observeConsentFixture(cancelled, DEFER_CONSENT);
  assert.throws(() => applyConsent(root, cancelled.id));
  assert.equal(gitFixture(root, "rev-parse", "HEAD"), before);
  assert.equal(loadActive(root)?.phase, "deliver");
  const fixture = prepareConsentFixture(root, { action: "deliver" });
  observeConsentFixture(fixture);
  writeFixture(root, "src/value.js", "module.exports=()=>999;\n");
  const index = gitFixture(root, "diff", "--cached", "--binary");
  assert.throws(() => applyConsent(root, fixture.id));
  assert.equal(gitFixture(root, "rev-parse", "HEAD"), before);
  assert.equal(gitFixture(root, "diff", "--cached", "--binary"), index);
  assert.equal(loadActive(root)?.phase, "deliver");
  assert.ok(existsSync(join(root, `doc/work/${CONSENT_WORK_ID}/10-pr.md`)));
});

test("deliver: 같은 세션의 반영 문서 교체만 이전 미응답 동의를 닫는다", async () => {
  await prepareDeliveryFixture(root);
  const head = gitFixture(root, "rev-parse", "HEAD");
  const prepare = (id: string) => JSON.parse(prepareConsent(root, { action: "deliver" }, { binding: { id, host: "claude" } })).id as string;
  const other = prepare("other"), first = prepare("owner"), same = prepare("owner");
  const observing = JSON.parse(prepareConsent(root, { action: "deliver" }, { binding: { id: "owner", host: "claude" } }));
  observeConsent(consentEvent({ ...observing, root, sessionId: "owner", toolUseId: "in-progress" }, "PreToolUse"));
  assert.ok(loadConsent(root, observing.id).binding);
  assert.equal(loadConsent(root, first).status, "pending");
  const doc = `doc/work/${CONSENT_WORK_ID}/10-pr.md`;
  writeFixture(root, doc, readFileSync(join(root, doc), "utf8").replace("함수 호출", "함수 호출과 결과 기록 대조"));
  const latest = prepare("owner");
  const requests = currentInteractions(root).requests;
  for (const id of [first, same]) {
    assert.equal(loadConsent(root, id).failure?.kind, "target");
    assert.equal(requests.find(r => r.origin.id === id)?.status, "superseded");
    assert.throws(() => applyConsent(root, id));
  }
  assert.ok(loadConsent(root, observing.id).binding);
  for (const id of [latest, other, observing.id]) assert.equal(loadConsent(root, id).status, "pending");
  assert.equal(gitFixture(root, "rev-parse", "HEAD"), head);
});
