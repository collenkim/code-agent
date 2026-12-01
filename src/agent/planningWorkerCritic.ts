import { hashPlan } from "../core/approval";
import { workDocsDir } from "./layout";
import { acceptanceCriteria } from "./workDocs";
import { reviewSourceBytes } from "./reviewWorkerState";
import { referenceProblem, ResultSchema, type PlanningState, type ResolvedResult, type TaskRecord } from "./planningState";
import { capturePlanningSnapshot, planningWorkerBinding, planningInputPolicy, planningWorkerHash as hash } from "./planningWorkerInput";
import type { Work } from "./work";

/** template/claude/agents/ca-critic.md의 의미 검토 범위. 문서 게이트의 통과를 승인으로 바꾸지 않는다. */
const CRITERIA = [
  { id: "PLAN-SOURCE", description: "지시서 원문·요구의 조건과 범위가 약화·누락되지 않았는지, 각 요구를 계획 파일의 실제 책임이 충족하는지 검토한다." },
  { id: "PLAN-IMPACT", description: "02 영향 경로의 호출자·공유 데이터·외부 계약과 보안·보존 조건에 회귀 검증 또는 보존 근거가 있는지 검토한다." },
  { id: "PLAN-DESIGN", description: "계획의 접근·파일·순서가 아키텍처·컨벤션·02 위험·03 설계·04 기능/오류 코드와 일치하며 임의의 구조를 발명하지 않았는지 검토한다." },
  { id: "PLAN-TESTS", description: "AC→TC가 실제 동작을 검증하고 예외·실패 경로와 테스트 전략 수준을 포함하는지, 계획에 필요한 테스트 파일이 있으며 TC를 실행할 수 있는지 검토한다." },
  { id: "PLAN-DECISIONS", description: "사람이 결정할 정책·범위를 계획이 임의로 확정하지 않았는지 검토하고 미확인 사항은 질문한다. 문구·배치 취향은 차단 사유가 아니다." },
];
export function capturePlanningCriticInput(work: Work, state: PlanningState, record: TaskRecord) {
  if (record.task.role !== "critic" || record.task.outputs.length) throw new Error("외부 critic은 문서 출력이 없는 critic 배정만 받습니다.");
  const snapshot = capturePlanningSnapshot(work, state, record), { directory, root, projectId, artifacts, sourceHashes } = snapshot;
  const plan = reviewSourceBytes(root, workDocsDir(work.active.id) + "/plan.json");
  if (!plan) throw new Error("현재 계획 초안이 필요합니다.");
  const attempt = record.attempts.at(-1)!;
  const subject = { kind: "plan-review", sourceInputHash: attempt.inputHash, planHash: hashPlan(JSON.parse(plan.toString("utf8"))) };
  const functional = reviewSourceBytes(root, workDocsDir(work.active.id) + "/04-functional.md")?.toString("utf8") ?? "";
  const criteria = [...CRITERIA, ...acceptanceCriteria(functional).map(id => ({ id,
    description: `${id}: 요구의 대상·입력·선행 상태·관측 결과·금지 조건이 구체적이고 계획 작업과 실행 가능한 TC로 충족되는지 검토한다.\n` +
      (functional.split(/\r?\n/).find(line => new RegExp("\\b" + id + "\\b").test(line))?.trim() ?? id) }))];
  const request = { schema: "agent-review.request" as const, schemaVersion: 2, requestId: attempt.dispatchId, projectId, kind: "plan" as const,
    subjectHash: hash(subject), criteria, artifacts, binding: planningWorkerBinding(work, record, subject) };
  return { directory, request, policy: planningInputPolicy(request, root), sourceHashes };
}
export type PlanningCriticInput = ReturnType<typeof capturePlanningCriticInput>;

/** 전체 봉투를 agent-review가 재검증한 뒤에만 호출한다. 생성 맥락은 원본 근거 위치로 위장하지 않는다. */
export function criticPlanningResult(work: Work, record: TaskRecord, proposal: Record<string, any>): ResolvedResult {
  const attempt = record.attempts.at(-1)!, worker = attempt.worker!;
  const assessment = proposal.assessment, result = proposal.result;
  if (record.task.outputs.length || !Array.isArray(assessment?.criteria) || !Array.isArray(assessment.findings) || !Array.isArray(assessment.questions)) throw new Error("critic 평가서가 없습니다.");
  const reference = (citation: { type: string; artifactId: string; startLine: number }) => {
    const artifact = worker.request.artifacts.find(item => item.id === citation.artifactId);
    if (citation.type !== "lines" || !artifact || !worker.sourceHashes[artifact.path]) throw new Error("critic 지적은 실제 원본 파일의 줄 근거가 필요합니다.");
    const ref = { path: artifact.path, line: citation.startLine }, problem = referenceProblem(work.repoRoot, ref);
    if (problem) throw new Error(problem);
    return ref;
  };
  const evidence = new Map<string, { path: string; line: number }>();
  for (const criterion of assessment.criteria) for (const citation of criterion.evidence) {
    // 기준 설명은 고정 맥락도 참고할 수 있으나 native 근거에는 실제 원본만 기록한다.
    const artifact = worker.request.artifacts.find(item => item.id === citation.artifactId);
    if (artifact && worker.sourceHashes[artifact.path]) { const ref = reference(citation); evidence.set(JSON.stringify(ref), ref); }
  }
  const findings = assessment.findings.map((finding: any) => {
    const refs = finding.evidence.map(reference);
    for (const ref of refs) evidence.set(JSON.stringify(ref), ref);
    if (!refs.length) throw new Error("critic 지적의 원본 근거가 없습니다.");
    return { id: finding.id, severity: finding.severity, detail: `[${finding.criterionIds.join(", ")}] ${finding.description}\n영향: ${finding.impact}\n수정 방향: ${finding.recommendation}`, source: refs[0] };
  });
  const completed = result.status !== "needs-context";
  const parsed = ResultSchema.parse({ taskId: record.task.id, dispatchId: attempt.dispatchId, inputHash: attempt.inputHash,
    status: completed ? "completed" : "needs-input", summary: `외부 계획 검토: ${result.status}`, evidence: [...evidence.values()], facts: [], artifacts: [], findings,
    questions: assessment.questions.map((question: any, index: number) => ({ id: "Q" + (index + 1),
      question: `[${question.criterionIds.join(", ")}] ${question.question}\n${question.reason}`, requirements: record.task.requirements })) }) as ResolvedResult;
  if ((completed && (!parsed.evidence.length || parsed.questions.length)) || (!completed && !parsed.questions.length)) throw new Error("critic 결과의 상태·근거·질문이 일치하지 않습니다.");
  return parsed;
}
