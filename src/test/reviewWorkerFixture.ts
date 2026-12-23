import assert from "node:assert/strict";
import { afterEach, beforeEach } from "node:test";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createStageRepo, removeStageRepo, repo, toReview, ORDER } from "./stageFixture";
import { requireValidatable } from "../agent/commands";
import { loadReview, openRound } from "../agent/review";
const workerCli = resolve(__dirname, "../../../agent-review/dist/src/cli.js");
const hostFixture = pathToFileURL(resolve(__dirname, "../../packages/worker-runtime/tests/fixtures/host.mjs")).href;
export let home: string, savedHome: string | undefined;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "review-worker-home-")));
  savedHome = process.env.CODE_AGENT_HOME; process.env.CODE_AGENT_HOME = home;
  createStageRepo();
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.CODE_AGENT_HOME; else process.env.CODE_AGENT_HOME = savedHome;
  removeStageRepo(); rmSync(home, { recursive: true, force: true });
});
export const current = () => loadReview(repo, "ORD-1", "order")!.rounds.at(-1)!;
export async function setup(mode = "pass", kind: "codex" | "claude" = "codex") {
  assert.ok(existsSync(workerCli), "agent-review 빌드가 필요합니다.");
  await toReview(); openRound(requireValidatable(repo, "review"));
  const executable = join(home, "host.mjs");
  writeFileSync(executable, [
    'import fs from "node:fs"; import path from "node:path";',
    'import { createRequire } from "node:module";',
    'import { run } from ' + JSON.stringify(hostFixture) + ';',
    'const repo = ' + JSON.stringify(repo) + ', mode = ' + JSON.stringify(mode) + ';',
    'let output = {};',
    'if (!process.argv.includes("--version")) {',
    'const round = JSON.parse(fs.readFileSync(path.join(repo, ".code-agent/work/ORD-1/order.review.json"), "utf8")).rounds.at(-1);',
    'const worker = round.reviewers.at(-1).worker, request = worker.request;',
    'const documents = request.artifacts.map(a => ({ ...a, lines: fs.readFileSync(path.join(repo, worker.directory, "inputs", a.path), "utf8").split(/\\r\\n|\\n|\\r/) }));',
    'const cite = (kind, index = 0) => { const a = documents.filter(a => a.kind === kind)[index]; return {type:"lines",artifactId:a.id,startLine:1,endLine:1,quote:a.lines[0]}; };',
    'const verification = documents.find(a => a.kind === "verification");',
    'const checks = JSON.parse(verification.lines.join("\\n")).checks;',
    'const supplement = documents.find(a => a.id === "supplement-1");',
    'const needs = mode === "needs" || (mode === "supplement-change" && !supplement);',
    'if (mode === "supplement-change" && supplement) fs.appendFileSync(path.join(repo, "caller.ts"), "// changed");',
    'output = {schema:"agent-review.assessment",schemaVersion:1,criteria:request.criteria.map(c => ({criterionId:c.id,outcome:needs ? "needs-context" : "no-issue",explanation:"합성 검토",evidence:[cite("requirements"),cite("plan"),cite("code"),{type:"verification",artifactId:verification.id,checkId:checks.find(check=>check.criterionIds.includes(c.id)).id}]})),findings:[],questions:[]};',
    'if (needs) output.questions = request.criteria.map((c,i)=>({id:"Q"+i,criterionIds:[c.id],question:"호출자 근거를 제공해 주세요.",reason:"호출자를 확인할 수 없습니다."}));',
    'if (mode === "multiple" || mode === "finding" || mode === "advisory") { output.criteria[0].outcome = "issue"; output.findings.push({id:"F-model",severity:mode === "advisory" ? "advisory" : "blocking",criterionIds:[request.criteria[0].id],description:"누락된 조건",impact:"잘못된 결과",recommendation:"조건 검사를 추가하세요.",evidence:mode === "multiple" ? [cite("code"),cite("code",1),output.criteria[0].evidence.at(-1)] : [cite("code")]}); }',
    'if (mode === "superseded") { const require = createRequire(import.meta.url); require(' + JSON.stringify(resolve(__dirname, "../agent/review.js")) + ').mutateReview(repo,"ORD-1","order",log=>{log.rounds.at(-1).reviewers.at(-1).ignored={at:new Date().toISOString(),reason:"orphaned"};return {log,value:null};}); }',
    'if (mode === "stale") fs.appendFileSync(path.join(repo, ' + JSON.stringify(ORDER + "/domain/Order.java") + '), "// changed");',
    'if (mode === "snapshot") fs.appendFileSync(path.join(repo,worker.directory,"inputs",request.artifacts[0].path),"changed");',
    'if (mode === "cancel") { const require = createRequire(import.meta.url); require(' + JSON.stringify(resolve(__dirname, "../agent/reviewWorker.js")) + ').settleReviewWorker(repo,"cancel",worker.dispatchId); }',
    'if (mode === "hook") { const require = createRequire(import.meta.url); try { require(' + JSON.stringify(resolve(__dirname, "../agent/reviewHook.js")) + ').observeReviewer({cwd:repo,hook_event_name:"SubagentStop",agent_type:"ca-reviewer",session_id:"dispatch:"+worker.dispatchId,agent_id:"agent-review:"+worker.dispatchId,last_assistant_message:"- 없음"}); throw Error("hook accepted worker"); } catch(e) { if (!e.message.includes("외부 리뷰는")) throw e; } }',
    '}',
    'run({kind:' + JSON.stringify(kind) + ',output});',
  ].join("\n"));
  writeFileSync(join(home, "agent-review.json"), JSON.stringify({ schema: "code-agent.agent-review", schemaVersion: 1, cli: workerCli,
    host: { schema: "agent-worker.host", schemaVersion: 1, kind, executable, model: "test-model", timeoutMs: 10000, maxPromptBytes: 1024 * 1024, maxOutputBytes: 1024 * 1024 } }));
}
export const skip = existsSync(workerCli) ? false : "agent-review 빌드 없음";
