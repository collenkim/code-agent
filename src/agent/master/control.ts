/**
 * `code-agent master call` — 요청 한 건을 받아 응답 한 건을 낸다. 판단 순서(모든 요청이 같다):
 *
 * 1. 꼴 검사(protocol.parseRequest) → hello 는 인증 없이 기능을 알린다. 페어링(pair.challenge·pair)은 토큰 없이, pair 는 PC 신뢰 키 서명으로
 *    인증해 연동 전에도 받는다(pairing.ts — 확인을 모두 통과하기 전에는 쓰지 않는다).
 * 2. 연동 확인(binding.json — 사람이 TTY 에서 켜거나 페어링한 프로젝트만) → 제어자 토큰 대조(unauthorized).
 * 3. 상태를 바꾸는 요청은 제어 잠금 안에서: commandId 기록 대조(같은 내용이면 기록된 응답, 다른 내용이면 conflict) → 소유·세대 대조
 *    (fenced·handover-in-progress·handover-unaccepted) → 실행·인계 재조정 → 처리 → 응답을 commandId 로 기록.
 * 4. 읽기 요청은 기록하지 않고, 지금 제어자의 요청이면 마지막 연락 시각만 고친다.
 *
 * 실행은 기존 흐름을 바꾸지 않는다: 감독이 호스트(claude -p)를 띄워 기존 스킬·hook·CLI 를 그대로 돌리고, 동의는 consent.ts 의 같은 적용
 * 함수로, 상태 조회는 stateView(읽기 전용)로 한다.
 */
import { randomUUID } from "crypto";
import { timingSafeEqual } from "crypto";
import { existsSync, rmSync, writeFileSync } from "fs";

import { consentReceipts } from "../consentReceipts";
import { readLease, releaseLease } from "../lease";
import { loadRequestSession } from "../request";
import { STATE_SCHEMA } from "../runtimeSelect";
import { GRAPH_VERSION } from "../graph/types";
import { stateView, type StateJson } from "../stateView";
import { developmentReview } from "./developmentReview";
import { consentsView, decideConsent, answerQuestions, questionsView } from "./delegation";
import { acceptHandover, abortHandover, advanceHandover, requestHandover } from "./handover";
import { liveness } from "./processes";
import { taskBranch } from "./taskBranch";
import type { KnowledgeHandoff } from "../plugins/protocol";
import {
  ACTIVE_RUN_STATES, COMMAND_TYPES, ControlError, DECISION_CATEGORIES, DELEGABLE_ACTIONS, ERROR_CODES, EVENT_TYPES, executionMain, HUMAN_ONLY_ACTIONS,
  KNOWLEDGE_HANDOFF_VERSIONS, knowledgeDigest, knowledgeHandoffOf, knowledgeRefPath, MAX_KNOWLEDGE_BYTES, MAX_KNOWLEDGE_REFS, mergePolicy, normalizedKnowledgeRefs, MUTATING_TYPES, OPEN_TYPES, PAIR_DOMAIN, PAIRING_VERSION, parseRequest, plain, PROTOCOL, PROTOCOL_VERSION, READ_TYPES,
  requestHash, requireHandoffVersion, sha256, SUPPORTED_VERSIONS, runExecutionOf, TERMINAL_RUN_STATES, UNSUPPORTED, validId, type RequestEnvelope, type ResponseEnvelope,
} from "./protocol";
import { activeRuns, createRun, newRunId, reconcileRuns, requestStop, spawnSupervisor } from "./runs";
import {
  CONTROL_LOCK, type CommandRecord, emit, eventPosition, grantViews, listRuns, masterPath, readBinding, readCommand, readEvents, readOwner, readRun, readWorkBinding, runPrompt,
  tokenHash, withLock, writeBinding, writeCommand, writeOwner, writeWorkBinding, appendGrantRow, type Binding, type Links, type Owner, type RunRecord,
} from "./store";
import { KNOWLEDGE_CAUSES, KNOWLEDGE_VERIFY_TTL_MS, knowledgeGate, knowledgeRecordFile, knowledgeView } from "../knowledgeGate";

const MAX_PROMPT = 20_000;

function packageVersion(): string {
  try { return (require("../../../package.json") as { version: string }).version; } catch { return "unknown"; }
}

function envelope(type: string, fields: Partial<ResponseEnvelope>, root?: string): ResponseEnvelope {
  const position = root ? eventPosition(root) : undefined;
  const owner = root ? safeOwner(root) : undefined;
  return {
    protocol: PROTOCOL, version: PROTOCOL_VERSION, ok: fields.ok ?? true, type, ...fields,
    ...(position && position.logId ? { events: position } : {}),
    ...(owner ? { ownership: { controller: owner.controller, generation: owner.generation, ...(owner.handover ? { handover: `${owner.handover.id}:${owner.handover.state}` } : {}) } } : {}),
    at: new Date().toISOString(),
  };
}
function safeOwner(root: string): Owner | undefined { try { return readOwner(root); } catch { return undefined; } }
function errorOf(error: unknown): { code: (typeof ERROR_CODES)[number]; message: string; detail?: unknown } {
  if (error instanceof Error && error.name === "ZodError") return { code: "invalid-request", message: "요청 스키마·입력 조건이 올바르지 않습니다", detail: JSON.parse(error.message) };
  if (error instanceof ControlError) return { code: error.code, message: error.message, ...(error.detail !== undefined ? { detail: error.detail } : {}) };
  return { code: "internal", message: (error instanceof Error ? error.message : String(error)).split("\n")[0] };
}

function authenticate(binding: Binding, request: RequestEnvelope): string {
  const controller = request.controller;
  const entry = controller ? binding.controllers[controller] : undefined;
  if (!controller || !entry || typeof request.token !== "string") throw new ControlError("unauthorized", "등록된 제어자와 토큰이 필요합니다");
  const given = Buffer.from(tokenHash(request.token)), stored = Buffer.from(entry.tokenHash);
  if (given.length !== stored.length || !timingSafeEqual(given, stored)) throw new ControlError("unauthorized", "토큰이 맞지 않습니다");
  return controller;
}

/** 상태를 바꾸는 요청의 소유 대조 — 인계 중 단계별로 받는 요청이 다르다 */
function fence(owner: Owner, request: RequestEnvelope): void {
  const action = request.type === "handover" ? String(request.payload?.action ?? "") : "";
  if (request.controller !== owner.controller) {
    throw new ControlError("fenced", `지금 제어자는 ${owner.controller}(세대 ${owner.generation})입니다 — 이 요청은 받지 않습니다`, { controller: owner.controller, generation: owner.generation });
  }
  if (request.generation !== owner.generation) {
    throw new ControlError("fenced", `세대가 다릅니다(요청 ${request.generation ?? "없음"}, 지금 ${owner.generation}) — 이전 소유의 늦은 요청은 받지 않습니다`, { generation: owner.generation });
  }
  const handover = owner.handover;
  if (!handover) return;
  if (handover.state === "transferred") {
    if (!(request.type === "handover" && (action === "accept" || action === "status"))) throw new ControlError("handover-unaccepted", `인계 ${handover.id} 를 먼저 인수(accept)하세요`);
    return;
  }
  const allowed = ["pause", "cancel", "reconcile", "revoke"].includes(request.type) || (request.type === "handover" && ["advance", "abort", "status"].includes(action));
  if (!allowed) throw new ControlError("handover-in-progress", `인계 ${handover.id} 가 진행 중입니다(${handover.state}) — 끝나거나 취소될 때까지 실행·판단을 받지 않습니다`);
}

function runSummary(run: RunRecord, deep = false): Record<string, unknown> {
  const now = Date.now();
  const beat = run.supervisor?.heartbeatAt ? now - Date.parse(run.supervisor.heartbeatAt) : null;
  return {
    runId: run.runId, commandId: run.commandId, state: run.state, mode: run.mode, sessionId: run.sessionId, links: run.links, workId: run.workId,
    hostKind: run.hostProfile?.kind ?? "claude", execution: run.execution ?? null, sessionConfirmed: run.sessionConfirmed ?? true, sessionAlias: run.sessionAlias ?? null,
    acceptedAt: run.acceptedAt, ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}), ...(run.outcome ? { outcome: run.outcome } : {}),
    ...(run.stop ? { stop: run.stop } : {}),
    liveness: {
      supervisor: run.supervisor ? { pid: run.supervisor.pid, heartbeatAgeMs: beat } : null,
      host: run.host ? { pid: run.host.pid, ...(deep && ACTIVE_RUN_STATES.includes(run.state) ? { process: liveness(run.host.pid, run.host.marker) } : {}), exitCode: run.host.exitCode ?? null } : null,
      progress: run.progress ?? null,
    },
  };
}

function hello(root: string, binding: Binding | undefined): unknown {
  const owner = binding ? safeOwner(root) : undefined;
  let strict = false;
  try { strict = (require("../work") as typeof import("../work")).loadManifestIfAny(root)?.workOrder.requireVerifiedApproval ?? false; } catch { strict = true; }
  return {
    protocol: PROTOCOL, versions: SUPPORTED_VERSIONS, codeAgent: { version: packageVersion(), stateSchema: STATE_SCHEMA, stateView: "code-agent.state v1" },
    execution: { framework: "langgraph", graphVersion: GRAPH_VERSION, checkpoint: "sqlite", resume: "code-agent flow advance --json", authority: "domain-records", arbitraryCheckpointResume: false },
    interactions: (require("../interactionService") as typeof import("../interactionService")).INTERACTION_CAPABILITIES,
    project: { root, projectId: binding?.projectId ?? null, enabled: !!binding },
    controllers: binding ? Object.keys(binding.controllers) : [],
    ownership: owner ? { controller: owner.controller, generation: owner.generation, handover: owner.handover ? { id: owner.handover.id, state: owner.handover.state, to: owner.handover.to } : null } : null,
    commands: { open: OPEN_TYPES, read: READ_TYPES, mutating: MUTATING_TYPES, all: COMMAND_TYPES },
    hosts: [{ kind: "claude", supported: true, modes: ["start", "continue"], output: "stream-json", profile: binding?.host.kind === "claude" ? { permissionMode: binding.host.permissionMode, allowedTools: binding.host.allowedTools, disallowedTools: binding.host.disallowedTools } : null },
      { kind: "codex", supported: true, modes: ["start", "continue"], output: "jsonl", session: "thread.started", approvalPolicy: "on-request" }],
    approvals: {
      human: ["tty", "claude-question", "codex-prompt", "codex-elicitation", "dashboard-human"],
      delegated: { channel: "master-delegation", verified: false, actions: DELEGABLE_ACTIONS, humanOnly: HUMAN_ONLY_ACTIONS, categories: DECISION_CATEGORIES, requires: "사람이 TTY 에서 준 grant(code-agent master grant)" },
      requireVerifiedApproval: strict, delegationAvailable: !!binding && !strict,
    },
    events: { types: EVENT_TYPES, pageLimit: binding?.policy.eventPageLimit ?? null, cursor: "seq(logId 안에서 1씩 증가)" },
    runStates: { all: [...ACTIVE_RUN_STATES, ...TERMINAL_RUN_STATES], active: ACTIVE_RUN_STATES, terminal: TERMINAL_RUN_STATES },
    errors: ERROR_CODES,
    policy: binding?.policy ?? null,
    unsupported: UNSUPPORTED,
    // 키·토큰·키 경로는 넣지 않는다 — 신뢰한 제어자 ID 와 관리 실행 호스트의 준비 상태만
    pairing: { supported: true, version: PAIRING_VERSION, signature: "Ed25519", domain: PAIR_DOMAIN, trustedControllers: (require("./trust") as typeof import("./trust")).trustedControllerIds() },
    managedHost: managedHost(root, binding),
    knowledge: knowledgeCapability(root),
  };
}

/**
 * hello.knowledge — 플러그인 이름·명령·설정 경로는 넣지 않는다. 모드, 인계 참조를 받는지(accepted), 지금 받는 인계 형식(versions — 형식 2는
 * 어댑터가 색인 식별을 대조하는 등록일 때만)과 이 빌드가 읽는 형식(supportedVersions), 상한(max·maxBytes), required 진행 게이트가 있다는
 * 표시(requiredGate)와 그 재개 코드·원인·회복 명령(gate)을 알린다. master 는 accepted 이고 versions 에 있는 형식으로만 knowledge 를 싣는다
 * (공통 계약 정본: agent-knowledge docs/integration.md 「인계 형식」·「송신 결정」).
 */
function knowledgeCapability(root: string): unknown {
  const link = knowledgeLinkOf(root);
  return {
    schemaVersion: 1, mode: link.mode,
    refs: {
      supported: true, accepted: link.refs, max: MAX_KNOWLEDGE_REFS, versions: acceptedHandoffVersions(link), supportedVersions: [...KNOWLEDGE_HANDOFF_VERSIONS],
      maxBytes: MAX_KNOWLEDGE_BYTES, requiredGate: true, requiredDefault: true, scope: "registered-docs",
    },
    gate: {
      resume: "knowledge-blocked", actions: ["knowledge-reverify", "knowledge-replan"], causes: KNOWLEDGE_CAUSES, ttlSeconds: KNOWLEDGE_VERIFY_TTL_MS / 1000,
      command: { type: "knowledge", actions: ["verify", "replace"] },
    },
  };
}

/**
 * 받는 프로젝트의 수신 범위 — 인계 참조의 원본 경로가 이 저장소의 등록 문서 안이어야 하고, 지식 검색 어댑터(agent-knowledge) 설정이 이
 * 저장소를 생산자 프로젝트에 대응시키면 참조의 원본(sourceId)·프로젝트(projectId)가 그 대응 안이어야 한다. 밖이면 받기 전에 사유와 함께
 * 거부한다 — 범위를 넓히지 않는다. 설정을 읽지 못하거나 대응이 없으면 대응 검사는 하지 않는다: 그때는 대조 자체가 어댑터 실패로 끝나
 * 진행 게이트가 원인 adapter 로 그 작업만 보류한다(설정을 고친 뒤 재검증).
 */
function requireKnowledgeScope(root: string, handoff: KnowledgeHandoff, plugin: string | undefined): void {
  const manifest = (require("../work") as typeof import("../work")).loadManifestIfAny(root);
  const docs = new Set((require("../plugins/defaults") as typeof import("../plugins/defaults")).docRefs(root, manifest).map((doc) => doc.path));
  let mapping: { project: string; sources?: string[] } | undefined;
  try {
    const stored = plugin ? (require("../plugins/store") as typeof import("../plugins/store")).readStore().plugins[plugin] : undefined;
    if (stored?.adapter.name === "agent-knowledge") {
      const ak = require("../plugins/agentKnowledge") as typeof import("../plugins/agentKnowledge");
      const at = stored.command.indexOf("--config");
      const loaded = ak.loadAdapterConfig(at >= 0 ? stored.command[at + 1] : undefined, process.env);
      mapping = loaded.ok ? ak.mapProject(loaded.config, root) : undefined;
    }
  } catch { mapping = undefined; }
  const outside: { itemId: string; segmentId?: string; reason: string }[] = [];
  normalizedKnowledgeRefs(handoff).forEach((ref, index) => {
    const source = ref.sourceId ?? ref.itemId.slice(0, ref.itemId.indexOf(":"));
    const projectId = handoff.version === 2 ? handoff.refs[index].projectId : undefined;
    const reason = !docs.has(knowledgeRefPath(ref)) ? "not-in-docs"
      : mapping && mapping.sources && !mapping.sources.includes(source) ? "out-of-scope"
        : mapping && projectId !== undefined && projectId !== mapping.project ? "out-of-scope" : undefined;
    if (reason) outside.push({ itemId: ref.itemId, ...(ref.segmentId ? { segmentId: ref.segmentId } : {}), reason });
  });
  if (outside.length) {
    throw new ControlError("invalid-request", `받는 프로젝트의 수신 범위 밖 참조 ${outside.length}개 — 등록 문서·대응 프로젝트 밖은 받지 않습니다(범위를 넓히지 않습니다)`,
      { reason: "knowledge-scope", refs: outside.slice(0, MAX_KNOWLEDGE_REFS) });
  }
}

/** 지금 받는 인계 형식 — 형식 2(색인 식별·분할)는 등록이 `context.docs.refs.indexed` 를 협의했을 때만 */
function acceptedHandoffVersions(link: { indexed: boolean }): number[] {
  return link.indexed ? [...KNOWLEDGE_HANDOFF_VERSIONS] : [1];
}

/** 인계를 받을 수 있는지 — 연결 상태·형식·수신 범위. submit start 와 인계 교체가 같은 검사를 쓴다 */
function requireKnowledgeAccepted(root: string, handoff: KnowledgeHandoff): void {
  // 받을 수 없는 참조를 조용히 버리지 않는다 — 버리면 master 는 근거가 전달된 줄 알고 code-agent 는 그 근거를 대조하지 않는다
  const link = knowledgeLinkOf(root);
  if (!link.refs) {
    throw new ControlError("invalid-state", `이 프로젝트는 지식 항목 참조를 받지 않습니다(지식 검색 ${link.mode}) — hello 의 knowledge.refs.accepted 가 true 일 때만 knowledge 를 보냅니다`,
      { reason: "knowledge-refs-not-accepted", mode: link.mode });
  }
  requireHandoffVersion(handoff, acceptedHandoffVersions(link));
  requireKnowledgeScope(root, handoff, link.plugin);
}

/** submit·교체 응답의 인계 접수 — 받았다(stored)와 검증됐다(verification)를 가른다 */
function knowledgeReceipt(root: string, knowledge: KnowledgeHandoff, workId: string | null): Record<string, unknown> {
  let verification = "pending";
  try { if (workId && stateView(root).work?.id === workId) verification = knowledgeGate(root, {}, Date.now(), workId).state; } catch { verification = "pending"; }
  return { refs: knowledge.refs.length, version: knowledge.version, digest: knowledgeDigest(knowledge), receipt: "stored", verification };
}

/**
 * 지식 검색 연결(`context.docs`) — 저장소 선언(code-agent.json plugins)과 이 PC 의 플러그인 등록. 설정을 읽지 못하면 off 다:
 * 인계 참조를 받았다가 검증할 길이 없는 것보다 받지 않는다고 알리는 편이 master 가 근거를 다른 경로로 옮길 수 있다.
 */
function knowledgeLinkOf(root: string): { mode: "off" | "shadow" | "enabled"; refs: boolean; indexed: boolean; plugin?: string } {
  try {
    const manifest = (require("../work") as typeof import("../work")).loadManifestIfAny(root);
    return (require("../plugins/run") as typeof import("../plugins/run")).knowledgeLink(manifest);
  } catch { return { mode: "off", refs: false, indexed: false }; }
}

/** 같은 인계인가 — 형식과 참조 집합(순서 무관, 정본 해시)이 같아야 한다 */
function sameKnowledge(a: KnowledgeHandoff | undefined, b: KnowledgeHandoff | undefined): boolean {
  return (a ? knowledgeDigest(a) : null) === (b ? knowledgeDigest(b) : null);
}
function managedHost(root: string, binding: Binding | undefined): unknown {
  try { return (require("./hostProfile") as typeof import("./hostProfile")).managedHostView(root, binding); }
  catch (error) {
    const problem = { code: "internal", message: (error instanceof Error ? error.message : String(error)).split("\n")[0] };
    const blocked = (hosts: ("claude" | "codex")[]) => ({ ready: false, state: "query-failed", blocking: hosts.map((host) => ({ host, ...problem })) });
    return { selected: null, source: null, installedHosts: [], execution: null, ready: false, state: "query-failed", problems: [problem],
      runSelection: { supported: true, modes: [] },
      runReadiness: { claude: blocked(["claude"]), codex: blocked(["codex"]), both: { claude: blocked(["claude", "codex"]), codex: blocked(["codex", "claude"]) } }, hosts: {} };
  }
}

/**
 * pair — 꼴 검사 → (제어 잠금 안) commandId 기록 대조(같은 내용이면 기록된 응답) → 챌린지·신뢰·서명·소유 확인 → 적용. 확인에서 거부하면 아무것도
 * 쓰지 않는다(commandId 기록·챌린지 사용 표시도). 챌린지가 있을 수 없는 프로젝트(master 폴더 없음)에는 잠금 파일도 만들지 않는다.
 */
function pairCommand(root: string, request: RequestEnvelope): ResponseEnvelope {
  const pairing = require("./pairing") as typeof import("./pairing");
  const check = pairing.checkPair(request);
  if (!existsSync(masterPath(root))) throw new ControlError("stale-state", "이 프로젝트에 페어링 챌린지가 없습니다 — pair.challenge 부터 받습니다");
  return withLock(root, CONTROL_LOCK, () => {
    const commandId = request.commandId!, type = request.type;
    const existing = readCommand(root, commandId);
    const hash = requestHash(request);
    if (existing) {
      if (existing.requestHash !== hash) {
        return envelope(type, { ok: false, commandId, error: { code: "conflict", message: `commandId ${commandId} 는 다른 내용으로 이미 받았습니다 — 실행하지 않습니다`, detail: { type: existing.type, status: existing.status } } }, root);
      }
      if (existing.status === "received") return interrupted(root, existing);
      return { ...(existing.response as ResponseEnvelope), replayed: true };
    }
    const verified = pairing.verifyPair(root, check, commandId);
    const record = { commandId, type, controller: check.controller, requestHash: hash };
    writeCommand(root, { ...record, receivedAt: new Date().toISOString(), status: "received", response: null });
    let response: ResponseEnvelope;
    try {
      const result = pairing.applyPair(root, verified, commandId);
      emit(root, "command.accepted", { commandId, data: { type } });
      response = envelope(type, { commandId, result }, root);
      writeCommand(root, { ...record, receivedAt: response.at, status: "accepted", response });
    } catch (error) {
      response = envelope(type, { ok: false, commandId, error: errorOf(error) }, root);
      writeCommand(root, { ...record, receivedAt: response.at, status: "rejected", response });
      emit(root, "command.rejected", { commandId, data: { type, code: response.error!.code } });
    }
    return response;
  });
}

function requireActiveSlot(root: string): void {
  const active = activeRuns(root);
  if (active.length) throw new ControlError("busy", `실행 중인 master 실행이 있습니다: ${active.map((run) => `${run.runId}(${run.state})`).join(", ")}`, { runs: active.map((run) => run.runId) });
}

function linksOf(raw: unknown): Links {
  if (raw === undefined) return {};
  if (!plain(raw)) throw new ControlError("invalid-request", "links 는 객체입니다");
  const links: Links = {};
  for (const key of ["missionId", "taskId", "attemptId", "planVersion", "invocationId"] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (!validId(value)) throw new ControlError("invalid-request", `links.${key} 형식이 올바르지 않습니다`);
    links[key] = value;
  }
  return links;
}

const STARTABLE = new Set(["no-work", "ready", "replan-required"]);
/** 재개 판정의 '다시 받을 확인 요청' → 그 동의 동작 */
const REVISE_ACTION: Record<string, string> = { "confirm-request": "request", "plan-consent": "plan", "deliver-consent": "deliver" };

/**
 * master 위임 판단이 수정 요청으로 닫은 확인 요청을 같은 세션이 고쳐 다시 준비할 자리인가. 재개 판정은 다시 받을 확인 요청을 사람 몫으로
 * 보이지만, 고쳐 다시 준비하는 것은 그 동의를 준비한 세션이고 다시 준비한 동의의 응답은 다시 사람이나 위임 판단이 한다.
 * 사람이 낸 수정 요청(위임 기록 없음)은 여기에 들지 않는다 — 사람 경로로 남는다.
 */
function delegatedRevision(root: string, view: StateJson, bound: string | null, sessionId: string): boolean {
  const action = REVISE_ACTION[view.resume.next.action];
  if (!bound || !action || !["needs-human", "reapproval-required"].includes(view.resume.code)) return false;
  const last = consentReceipts(root, bound).filter((receipt) => receipt.action === action).at(-1);
  return last?.status === "changes-requested" && last.channel === "master-delegation" && last.delegation?.verdict === "request-changes" && last.preparedSession?.id === sessionId;
}

function submit(root: string, binding: Binding, owner: Owner, request: RequestEnvelope, mode: "start" | "continue", payload: Record<string, unknown>): unknown {
  requireActiveSlot(root);
  const prompt = typeof payload.prompt === "string" ? payload.prompt.trim() : "";
  if (!prompt || prompt.length > MAX_PROMPT) throw new ControlError("invalid-request", `prompt 는 1~${MAX_PROMPT}자입니다`);
  const links = linksOf(payload.links);
  const timeoutMs = payload.timeoutMs === undefined ? binding.policy.runTimeoutMs
    : typeof payload.timeoutMs === "number" && Number.isInteger(payload.timeoutMs) && payload.timeoutMs >= 1_000 && payload.timeoutMs <= binding.policy.runTimeoutMs ? payload.timeoutMs
      : (() => { throw new ControlError("invalid-request", `timeoutMs 는 1000~${binding.policy.runTimeoutMs} 입니다`); })();
  const runs = listRuns(root);
  const { profileFor, selectedProfile, requireResumeProfile, requireRunHosts, requireExecutionHosts } = require("./hostProfile") as typeof import("./hostProfile");
  // 새 실행만 실행 방식을 고른다 — 이어 실행은 이전 실행(그 작업에 고정된 선택)을 그대로 쓴다
  const requested = runExecutionOf(payload.execution);
  if (requested && mode === "continue") throw new ControlError("invalid-request", "이어 실행은 이전 실행의 실행 방식을 씁니다 — execution 은 start 에만 보냅니다");
  // 지식 참조도 새 실행만 받는다(실행 방식과 같은 규칙) — 이어 실행은 이전 실행의 인계를 그대로 쓴다
  const handoff = knowledgeHandoffOf(payload.knowledge);
  if (handoff && mode === "continue") throw new ControlError("invalid-request", "이어 실행은 이전 실행의 인계 근거를 씁니다 — knowledge 는 start 에만 보냅니다");
  if (handoff) requireKnowledgeAccepted(root, handoff);
  if (requested) requireExecutionHosts(root, requested);
  let execution = requested;
  let knowledge = handoff;
  let profile = requested ? profileFor(binding, executionMain(requested)) : selectedProfile(root, binding);
  let sessionId: string;
  if (mode === "continue") {
    if (typeof payload.sessionId !== "string") throw new ControlError("invalid-request", "이어 실행에는 sessionId 가 필요합니다");
    const previous = runs.filter((run) => run.sessionId === payload.sessionId || run.sessionAlias === payload.sessionId);
    if (!previous.length) throw new ControlError("not-found", "이 프로젝트의 master 실행 세션이 아닙니다");
    const last = previous.at(-1)!;
    profile = requireResumeProfile(root, binding, last);
    execution = last.execution;
    knowledge = last.knowledge;
    sessionId = last.sessionId;
  } else sessionId = randomUUID();
  const expect = request.expect ?? {};
  let view = stateView(root, { session: sessionId, expectState: expect.stateVersion, expectWork: expect.work === null ? "" : expect.work ?? undefined, expectAttempt: expect.attempt === null ? "" : expect.attempt ?? undefined });
  if (view.resume.code === "stale-request") throw new ControlError("stale-state", "조회한 뒤 상태가 바뀌었습니다 — 다시 조회해 판단하세요", { stateVersion: view.stateVersion, mismatches: view.expect?.mismatches });
  // 끝난 master 실행의 세션이 쥔 임대는 그 실행의 종료가 확인됐으므로 푼다 — 다른 세션의 임대는 건드리지 않는다
  if (view.resume.code === "ownership-conflict") {
    const lease = readLease(root);
    const ours = lease && runs.some((run) => run.sessionId === lease.session && TERMINAL_RUN_STATES.includes(run.state));
    if (!ours) throw new ControlError("busy", "다른 세션이 이 작업을 진행 중입니다(작업 임대) — 그 실행이 끝났는지 확인될 때까지 새로 시작하지 않습니다", { resume: view.resume });
    releaseLease(root);
    view = stateView(root, { session: sessionId });
  }
  const workId = view.work?.id ?? null;
  let requestId: string | null = null;
  try { requestId = workId ? null : loadRequestSession(root)?.id ?? null; } catch { requestId = null; }
  const bound = workId ?? requestId;
  if (bound) {
    const work = readWorkBinding(root, bound);
    if (!work) throw new ControlError("not-enabled", `작업 ${bound} 는 master 실행이 연 작업이 아닙니다 — 연동하지 않은 작업은 이어 실행하지 않습니다`);
    if (work.links.missionId && links.missionId && work.links.missionId !== links.missionId) throw new ControlError("conflict", `작업 ${bound} 는 임무 ${work.links.missionId} 에 묶여 있습니다`);
    if (work.links.taskId && links.taskId && work.links.taskId !== links.taskId) throw new ControlError("conflict", `작업 ${bound} 는 master 작업 ${work.links.taskId} 에 묶여 있습니다`);
    // 이미 연 작업은 처음 고정한 실행 방식을 따른다(없으면 프로젝트 실행 방식) — 요청의 선택으로 진행 중인 작업의 호스트를 바꾸지 않는다.
    // 호스트를 바꾸는 것은 사람의 execution --handoff 뿐이고, 그 인계가 작업의 선택도 바꾼다
    if (mode === "start" && (requested || work.execution)) {
      execution = work.execution;
      profile = execution ? profileFor(binding, executionMain(execution)) : selectedProfile(root, binding);
    }
    // 인계 근거도 처음 연 실행이 작업에 고정한다. 실행 방식과 달리 다른 참조를 조용히 갈음하지 않는다 — master 는 보낸 근거가 쓰인다고
    // 알기 때문이다. 같은 참조의 재전송은 받고, 참조 없이 시작하면 작업에 고정된 참조를 이어 쓴다
    if (mode === "start" && handoff && !sameKnowledge(handoff, work.knowledge)) {
      throw new ControlError("conflict", `작업 ${bound} 는 고정된 인계 근거가 있습니다 — 다른 knowledge 로 바꾸려면 knowledge replace(재계획)를 씁니다`,
        { workId: bound, refs: work.knowledge?.refs.length ?? 0, digest: work.knowledge ? knowledgeDigest(work.knowledge) : null });
    }
    // 이어 실행·재개도 작업 연결의 인계를 쓴다 — 명시적 교체(knowledge replace)가 바꾼 것이 정본이고, 이전 실행 기록을 몰래 다시 쓰지 않는다
    knowledge = work.knowledge;
  } else if (mode === "continue") {
    // 작업 없이 이어 실행 — 이전 실행이 작업을 열지 않았거나 반영으로 닫았다. 같은 세션의 대화를 잇는 것이라 받는다
  }
  // 실제로 쓸 호스트의 준비만 본다(주 호스트와, both 면 교차 검증 호스트) — 작업에 고정된 방식으로 바뀐 요청의 호스트는 실행하지 않으므로 보지 않는다
  requireRunHosts(root, profile, execution);
  const waitingOnOwnAttempt = view.resume.code === "wait" && mode === "continue" && view.resume.reasons.every((reason) => reason.code === "attempt-running");
  const hostHandoff = mode === "start" ? (require("./hostHandoff") as typeof import("./hostHandoff")).pendingHostHandoff(root, profile) : undefined;
  const prepareAfterHandoff = hostHandoff && view.resume.code === "needs-human" && ["answer-questions", "confirm-request", "plan-consent", "deliver-consent", "human-input"].includes(view.resume.next.action);
  if (!STARTABLE.has(view.resume.code) && !waitingOnOwnAttempt && !prepareAfterHandoff && !(mode === "continue" && delegatedRevision(root, view, bound, sessionId))) {
    const code = view.resume.code === "wait" ? "busy" : "invalid-state";
    throw new ControlError(code, `지금 code-agent 재개 판정(${view.resume.code}: ${view.resume.next.action})에서는 실행을 시작하지 않습니다 — ${view.resume.next.by === "human" ? "판단(decide·answer)이나 사람의 조치가 먼저입니다" : "기다린 뒤 다시 조회하세요"}`,
      { resume: view.resume, stateVersion: view.stateVersion });
  }
  if (mode === "start" && workId && view.resume.code === "no-work") throw new ControlError("invalid-state", "작업 상태를 다시 조회하세요");
  const runId = newRunId();
  const at = new Date().toISOString();
  const text = [`[code-agent master 실행 ${runId}${links.missionId ? ` · 임무 ${links.missionId}` : ""}${links.taskId ? ` · 작업 ${links.taskId}` : ""}${links.attemptId ? ` · 시도 ${links.attemptId}` : ""}]`, "", prompt,
    ...(hostHandoff ? [`호스트 인계 ${hostHandoff.id}: 기존 작업 ${bound ?? "준비"}의 ID·종류·승인을 유지하세요. 새 작업을 접수하지 않습니다. 인계는 답이나 승인이 아닙니다. 미응답 질문을 현재 세션으로 재발행하고 필요한 동의는 prepare까지만 한 뒤 사람 응답을 기다리세요.`, JSON.stringify(hostHandoff.questions)] : []), ""].join("\n");
  writeFileSync(runPrompt(root, runId), text, "utf8");
  const run: RunRecord = {
    version: 1, runId, commandId: request.commandId!, controller: owner.controller, generation: owner.generation, mode, links, state: "accepted", acceptedAt: at, updatedAt: at,
    sessionId, hostProfile: profile, ...(execution ? { execution } : {}), ...(knowledge ? { knowledge } : {}), ...(hostHandoff ? { handoffId: hostHandoff.id } : {}), ...(profile.kind === "codex" ? { sessionAlias: sessionId, sessionConfirmed: mode === "continue" } : {}),
    ...(mode === "continue" ? { resumeOf: sessionId } : {}), promptHash: `sha256:${sha256(text)}`, timeoutMs,
    workId: bound, baseHead: view.repo.head, baseStateVersion: view.stateVersion, history: [{ at, state: "accepted" }],
  };
  createRun(root, run);
  emit(root, "run.accepted", { runId, commandId: request.commandId, stateVersion: view.stateVersion, data: { mode, sessionId, links, workId: bound } });
  spawnSupervisor(root, runId);
  return { runId, sessionId, state: "accepted", mode, workId: bound, stateVersion: view.stateVersion, resume: view.resume.code, hostKind: profile.kind, execution: execution ?? null,
    // 인계가 있는 실행만 — knowledge 가 없는 실행의 응답에는 knowledge 키가 없다
    ...(knowledge ? { knowledge: knowledgeReceipt(root, knowledge, workId) } : {}) };
}

function dispatch(root: string, binding: Binding, owner: Owner, request: RequestEnvelope): unknown {
  const payload = request.payload ?? {};
  const ctx = { controller: owner.controller, generation: owner.generation, commandId: request.commandId ?? "" };
  switch (request.type) {
    case "task-branch": return taskBranch(root, payload, owner.controller);
    case "submit": {
      const mode = payload.mode === "continue" ? "continue" : payload.mode === "start" || payload.mode === undefined ? "start" : undefined;
      if (!mode) throw new ControlError("invalid-request", "mode 는 start 또는 continue 입니다");
      return submit(root, binding, owner, request, mode, payload);
    }
    case "resume": {
      if (!validId(payload.runId)) throw new ControlError("invalid-request", "runId 가 필요합니다");
      const run = readRun(root, payload.runId);
      if (!run) throw new ControlError("not-found", `실행 ${payload.runId} 가 없습니다`);
      if (!["paused", "blocked", "completed", "failed", "unknown", "cancelled"].includes(run.state)) throw new ControlError("invalid-state", `${run.state} 실행은 이어 가지 않습니다`);
      return submit(root, binding, owner, request, "continue", { ...payload, sessionId: run.sessionId, links: payload.links ?? run.links,
        prompt: typeof payload.prompt === "string" ? payload.prompt : "중단한 자리에서 이어 간다. code-agent status 로 위치를 확인하고 ca-next 절차대로 진행한다." });
    }
    case "pause": case "cancel": {
      if (!validId(payload.runId)) throw new ControlError("invalid-request", "runId 가 필요합니다");
      const result = requestStop(root, payload.runId, { mode: request.type, reason: typeof payload.reason === "string" ? payload.reason.slice(0, 300) : `master ${request.type}`,
        by: `controller:${owner.controller}`, commandId: request.commandId, graceMs: typeof payload.graceMs === "number" ? Math.max(0, Math.min(payload.graceMs, binding.policy.stopGraceMs)) : binding.policy.stopGraceMs,
        force: payload.force === true, waitMs: typeof payload.waitMs === "number" ? payload.waitMs : 0 });
      return { run: runSummary(result.run, true), stopped: result.stopped, requested: true,
        note: result.stopped ? "실행이 멈췄습니다(끝 상태 확인)" : "정지를 요청했습니다 — 실제 정지는 run.finished 이벤트나 snapshot 으로 확인합니다" };
    }
    case "decide": return decideConsent(root, ctx, payload, () => stateView(root).stateVersion, request.expect?.stateVersion);
    case "answer": {
      const workId = typeof payload.workId === "string" ? payload.workId : stateView(root).work?.id ?? loadRequestSession(root)?.id;
      if (!workId) throw new ControlError("invalid-state", "답할 작업이 없습니다");
      return answerQuestions(root, ctx, payload, workId);
    }
    case "handover": {
      const action = payload.action;
      // 요청 뒤 바로 한 단계 진행 — 멈출 실행이 없으면 그 자리에서 넘긴다(인수는 새 제어자가 따로 한다)
      if (action === "request") { requestHandover(root, binding, owner, payload.to, request.commandId!); return advanceHandover(root, binding.policy) ?? null; }
      if (action === "advance") return advanceHandover(root, binding.policy) ?? null;
      if (action === "accept") return acceptHandover(root, owner, request.controller!, request.generation, payload.handoverId);
      if (action === "abort") return abortHandover(root, owner, payload.handoverId);
      if (action === "status") return owner;
      throw new ControlError("invalid-request", "handover action 은 request·advance·accept·abort·status 입니다");
    }
    case "reconcile": {
      const changed = reconcileRuns(root, binding.policy, true);
      advanceHandover(root, binding.policy);
      return { changed: changed.map((run) => runSummary(run)), runs: listRuns(root).slice(-10).map((run) => runSummary(run, true)) };
    }
    case "policy": {
      const next = mergePolicy(binding.policy, payload.patch);
      writeBinding(root, { ...binding, policy: next });
      emit(root, "policy.changed", { commandId: request.commandId, data: { policy: next, by: owner.controller } });
      return { policy: next };
    }
    case "knowledge": return knowledgeCommand(root, owner, request);
    case "revoke": {
      const grant = grantViews(root).find((item) => item.id === payload.grantId);
      if (!grant || grant.controller !== owner.controller) throw new ControlError("grant-missing", "이 제어자의 권한이 아닙니다");
      if (grant.revoked) return { grantId: grant.id, revoked: grant.revoked };
      const at = new Date().toISOString();
      appendGrantRow(root, { type: "revoke", at, id: grant.id, by: { kind: "controller", name: owner.controller }, ...(typeof payload.reason === "string" ? { reason: payload.reason.slice(0, 300) } : {}) });
      emit(root, "grant.revoked", { commandId: request.commandId, data: { grantId: grant.id, by: `controller:${owner.controller}` } });
      return { grantId: grant.id, revoked: { at, by: `controller:${owner.controller}` } };
    }
  }
  throw new ControlError("unsupported", `지원하지 않는 명령: ${request.type}`);
}

/**
 * `knowledge` — 작업에 고정된 인계 근거의 회복. verify: 같은 참조만 다시 검증한다(지금 작업만, 새 검색 없음). replace: 명시적 재계획으로 인계를
 * 바꾼다(reason 필수, knowledge null 이면 인계를 뗀다) — 검증 기록을 지우고 이력을 남긴다. 인계 해시가 승인 근거에 묶여 있어 옛 승인은
 * 다시 받는다. 이 작업의 실행이 진행 중이면 하지 않는다.
 */
function knowledgeCommand(root: string, owner: Owner, request: RequestEnvelope): unknown {
  const payload = request.payload ?? {};
  const current = stateView(root).work?.id ?? null;
  const workId = typeof payload.workId === "string" ? payload.workId : current;
  if (!workId) throw new ControlError("invalid-state", "인계 근거를 다룰 작업이 없습니다");
  const work = readWorkBinding(root, workId);
  if (!work) throw new ControlError("not-enabled", `작업 ${workId} 는 master 실행이 연 작업이 아닙니다`);
  if (listRuns(root).some((run) => run.workId === workId && ACTIVE_RUN_STATES.includes(run.state))) {
    throw new ControlError("busy", `작업 ${workId} 의 실행이 진행 중입니다 — 멈춘 뒤 인계 근거를 다룹니다`);
  }
  if (payload.action === "verify") {
    if (current !== workId) throw new ControlError("invalid-state", "지금 작업만 다시 검증합니다 — 검증은 지금 작업 트리의 문서와 대조합니다", { workId, current });
    if (!work.knowledge) throw new ControlError("invalid-state", `작업 ${workId} 에는 인계 근거가 없습니다`);
    const manifest = (require("../work") as typeof import("../work")).loadManifestIfAny(root);
    if (!manifest) throw new ControlError("invalid-state", "code-agent.json 이 없어 검증하지 않습니다");
    const gate = (require("../knowledgeContext") as typeof import("../knowledgeContext")).verifyHandoff(root, manifest, "master");
    emit(root, gate.state === "blocked" ? "knowledge.blocked" : "knowledge.verified", { commandId: request.commandId,
      data: { workId, state: gate.state, digest: gate.digest, blocked: gate.blocked.slice(0, MAX_KNOWLEDGE_REFS) } });
    const view = stateView(root);
    return { workId, knowledge: knowledgeView(gate) ?? { state: "none" }, resume: view.resume, stateVersion: view.stateVersion };
  }
  if (payload.action === "replace") {
    const reason = typeof payload.reason === "string" ? payload.reason.trim().slice(0, 300) : "";
    if (!reason) throw new ControlError("invalid-request", "인계 교체에는 reason(재계획 사유)이 필요합니다");
    if (payload.knowledge !== null && payload.knowledge === undefined) throw new ControlError("invalid-request", "knowledge 가 필요합니다(인계를 떼려면 null)");
    const next = payload.knowledge === null ? undefined : knowledgeHandoffOf(payload.knowledge);
    if (next) requireKnowledgeAccepted(root, next);
    const from = work.knowledge ? knowledgeDigest(work.knowledge) : null;
    const to = next ? knowledgeDigest(next) : null;
    if (from === to) {
      const view = stateView(root);
      return { workId, replaced: false, knowledge: next ? knowledgeReceipt(root, next, workId) : null, resume: view.resume, stateVersion: view.stateVersion };
    }
    const at = new Date().toISOString();
    const { knowledge: _previous, ...rest } = work;
    writeWorkBinding(root, { ...rest, ...(next ? { knowledge: next } : {}),
      knowledgeHistory: [...(work.knowledgeHistory ?? []), { at, from, to, reason, controller: owner.controller, commandId: request.commandId ?? "" }].slice(-20) });
    rmSync(knowledgeRecordFile(root, workId), { force: true });
    emit(root, "knowledge.replaced", { commandId: request.commandId, data: { workId, from, to, refs: next?.refs.length ?? 0, reason } });
    const view = stateView(root);
    return { workId, replaced: true, knowledge: next ? knowledgeReceipt(root, next, workId) : null, approval: view.approval, resume: view.resume, stateVersion: view.stateVersion };
  }
  throw new ControlError("invalid-request", "knowledge action 은 verify·replace 입니다");
}

function read(root: string, binding: Binding, request: RequestEnvelope): unknown {
  const payload = request.payload ?? {};
  switch (request.type) {
    case "snapshot": {
      reconcileRuns(root, binding.policy);
      const view: StateJson = stateView(root);
      const runs = listRuns(root);
      return {
        project: { projectId: binding.projectId, root }, owner: readOwner(root), policy: binding.policy,
        runs: { active: runs.filter((run) => ACTIVE_RUN_STATES.includes(run.state)).map((run) => runSummary(run, true)), recent: runs.slice(-10).map((run) => runSummary(run)) },
        state: view, events: eventPosition(root),
        works: [...new Set([view.work?.id, ...runs.map((run) => run.workId)].filter((id): id is string => !!id))].map((id) => readWorkBinding(root, id) ?? { workId: id, bound: false }),
      };
    }
    case "events": {
      const after = typeof payload.after === "number" && Number.isInteger(payload.after) && payload.after >= 0 ? payload.after : 0;
      const limit = typeof payload.limit === "number" ? Math.max(1, Math.min(payload.limit, binding.policy.eventPageLimit)) : binding.policy.eventPageLimit;
      return readEvents(root, after, typeof payload.logId === "string" ? payload.logId : undefined, limit);
    }
    case "heartbeat": {
      reconcileRuns(root, binding.policy);
      const owner = readOwner(root);
      return { owner, runs: activeRuns(root).map((run) => runSummary(run)), events: eventPosition(root), stateVersion: stateView(root).stateVersion };
    }
    case "command": {
      if (!validId(payload.commandId)) throw new ControlError("invalid-request", "commandId 가 필요합니다");
      const record = readCommand(root, payload.commandId);
      if (!record) return { commandId: payload.commandId, known: false };
      if (record.controller && record.controller !== request.controller) throw new ControlError("unauthorized", "다른 제어자의 명령입니다");
      const run = record.runId ? readRun(root, record.runId) : undefined;
      return { commandId: record.commandId, known: true, type: record.type, status: record.status, receivedAt: record.receivedAt, requestHash: record.requestHash,
        response: record.response, ...(run ? { run: runSummary(run, true), phase: run.state } : {}) };
    }
    case "result": {
      if (!validId(payload.runId)) throw new ControlError("invalid-request", "runId 가 필요합니다");
      const run = readRun(root, payload.runId);
      if (!run) throw new ControlError("not-found", `실행 ${payload.runId} 가 없습니다`);
      const final = TERMINAL_RUN_STATES.includes(run.state);
      const review = final ? (run.result as { developmentReview?: unknown } | undefined)?.developmentReview
        : developmentReview(root, run, false);
      return { run: { ...runSummary(run, true), ...(review ? { developmentReview: review } : {}) },
        result: run.result ?? null, final };
    }
    case "questions": {
      const workId = typeof payload.workId === "string" ? payload.workId : stateView(root).work?.id ?? loadRequestSession(root)?.id;
      if (!workId) return { workId: null, questions: [] };
      return questionsView(root, workId);
    }
    case "consents": {
      const view = stateView(root);
      const ids = Array.isArray(payload.ids) ? payload.ids.filter((id): id is string => typeof id === "string") : view.consents.open.map((entry) => entry.id);
      return { consents: consentsView(root, ids) };
    }
    case "grants": return { grants: grantViews(root).filter((grant) => grant.controller === request.controller) };
  }
  throw new ControlError("unsupported", `지원하지 않는 명령: ${request.type}`);
}

/** 요청 한 건 → 응답 한 건. 던지지 않는다(오류는 ok:false 응답) */
export function call(root: string, text: string): ResponseEnvelope {
  let request: RequestEnvelope;
  try { request = parseRequest(text); }
  catch (error) { return envelope("invalid", { ok: false, error: errorOf(error) }); }
  const type = request.type;
  try {
    const binding = readBinding(root);
    if (type === "hello") return envelope(type, { result: hello(root, binding) }, binding ? root : undefined);
    if (type === "pair.challenge") {
      const result = (require("./pairing") as typeof import("./pairing")).pairChallenge(root, request);
      return envelope(type, { result }, binding ? root : undefined);
    }
    if (type === "pair") return pairCommand(root, request);
    if (!binding) throw new ControlError("not-enabled", "이 프로젝트는 master 연동이 켜져 있지 않습니다 — 사람이 터미널에서 code-agent master enable 로 켜거나 PC 신뢰 뒤 대시보드에서 페어링합니다");
    const controller = authenticate(binding, request);
    if (type === "interactions" || type === "interaction" || type === "interaction.result") {
      return envelope(type, { result: (require("../interactionService") as typeof import("../interactionService")).queryInteractions(root, binding, type, request.payload ?? {}) }, root);
    }
    if (type === "interaction.respond") {
      return withLock(root, CONTROL_LOCK, () => {
        const current = readBinding(root), owner = readOwner(root);
        if (!current || !owner) throw new ControlError("not-enabled", "연동이 해제됐습니다");
        authenticate(current, request); fence(owner, request);
        return envelope(type, { commandId: request.commandId, result: (require("../interactionService") as typeof import("../interactionService")).respondInteraction(root, current, request) }, root);
      });
    }
    if (!(MUTATING_TYPES as readonly string[]).includes(type)) {
      try {
        withLock(root, CONTROL_LOCK, () => {
          const owner = readOwner(root);
          if (owner && controller === owner.controller && request.generation === owner.generation && !owner.handover) touchOwner(root);
        }, 200);
      } catch (error) { if (!(error instanceof ControlError) || error.code !== "busy") throw error; }
      return envelope(type, { result: read(root, binding, request) }, root);
    }
    return withLock(root, CONTROL_LOCK, () => {
      if (type === "task-branch") {
        const current = readBinding(root), owner = readOwner(root);
        if (!current || !owner) throw new ControlError("not-enabled", "연동이 해제됐습니다");
        authenticate(current, request);
        fence(owner, request);
      }
      const existing = readCommand(root, request.commandId!);
      const hash = requestHash(request);
      if (existing) {
        if (existing.requestHash !== hash) {
          return envelope(type, { ok: false, commandId: request.commandId, error: { code: "conflict", message: `commandId ${request.commandId} 는 다른 내용으로 이미 받았습니다 — 실행하지 않습니다`, detail: { type: existing.type, status: existing.status } } }, root);
        }
        if (existing.status === "received" && type === "task-branch") {
          // ref 변경과 응답 저장 사이 중단은 현재 ref로만 확인한다. 과거 요청을 다시 적용하지 않는다.
          const result = taskBranch(root, request.payload ?? {}, controller, true);
          const response = envelope(type, { commandId: existing.commandId, result }, root);
          writeCommand(root, { ...existing, status: "accepted", response });
          return { ...response, replayed: true };
        }
        if (existing.status === "received") return interrupted(root, existing);
        return { ...(existing.response as ResponseEnvelope), replayed: true };
      }
      const owner = readOwner(root);
      if (!owner) throw new ControlError("not-enabled", "연동 소유 기록(owner.json)이 없습니다 — 사람이 code-agent master enable 로 다시 켭니다");
      let response: ResponseEnvelope;
      let runId: string | undefined;
      let branchApplied = false;
      // 처리 전에 받은 사실을 먼저 남긴다 — 처리 도중 끊기면 같은 commandId 의 재전송이 다시 실행하지 않고 실제 결과를 대조한다
      writeCommand(root, { commandId: request.commandId!, type, controller, generation: request.generation, requestHash: hash, receivedAt: new Date().toISOString(), status: "received", response: null });
      try {
        fence(owner, request);
        reconcileRuns(root, binding.policy);
        if (!(type === "handover" && request.payload?.action !== "advance")) advanceHandover(root, binding.policy);
        const current = readOwner(root) ?? owner;
        fence(current, request);
        const result = dispatch(root, binding, current, request);
        branchApplied = type === "task-branch";
        runId = plain(result) && typeof result.runId === "string" ? result.runId : undefined;
        touchOwner(root);
        emit(root, "command.accepted", { commandId: request.commandId, ...(runId ? { runId } : {}), data: { type } });
        response = envelope(type, { commandId: request.commandId, result }, root);
        writeCommand(root, { commandId: request.commandId!, type, controller, generation: request.generation, requestHash: hash, receivedAt: response.at, status: "accepted", response, ...(runId ? { runId } : {}) });
      } catch (error) {
        // ref 변경 이후의 기록 오류는 거절로 덮지 않는다. received 재전송에서 실제 ref를 확인한다.
        if (branchApplied) throw error;
        response = envelope(type, { ok: false, commandId: request.commandId, error: errorOf(error) }, root);
        writeCommand(root, { commandId: request.commandId!, type, controller, generation: request.generation, requestHash: hash, receivedAt: response.at, status: "rejected", response });
        emit(root, "command.rejected", { commandId: request.commandId, data: { type, code: response.error!.code } });
      }
      return response;
    });
  } catch (error) {
    return envelope(type, { ok: false, ...(request.commandId ? { commandId: request.commandId } : {}), error: errorOf(error) });
  }
}

/**
 * 처리 도중 끊긴 명령의 재전송 — 다시 실행하지 않는다. 그 명령으로 접수된 실행이 있으면 그 실행을 돌려주고, 없으면 결과를 확인할 수
 * 없다고 알린다(받는 쪽이 snapshot 으로 대조한다).
 */
function interrupted(root: string, record: CommandRecord): ResponseEnvelope {
  const run = listRuns(root).find((item) => item.commandId === record.commandId);
  if (run) {
    const result = { runId: run.runId, sessionId: run.sessionId, state: run.state, mode: run.mode, workId: run.workId, stateVersion: run.baseStateVersion, recovered: true };
    const response = envelope(record.type, { commandId: record.commandId, result, replayed: true }, root);
    writeCommand(root, { ...record, status: "accepted", response: { ...response, replayed: undefined }, runId: run.runId });
    return response;
  }
  return envelope(record.type, { ok: false, commandId: record.commandId, replayed: true, error: { code: "internal",
    message: "이 명령은 처리 도중 끊겼고 결과를 확인할 수 없습니다 — 다시 실행하지 않습니다. snapshot 으로 상태를 대조한 뒤 새 commandId 로 요청하세요" } }, root);
}

/** CONTROL_LOCK 안에서만 부른다 — 인계 세대와 마지막 연락 시각을 함께 보존한다. */
function touchOwner(root: string): void {
  const owner = readOwner(root);
  if (!owner) return;
  writeOwner(root, { ...owner, lastSeenAt: new Date().toISOString() });
}
