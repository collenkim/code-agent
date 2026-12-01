import { readFileSync } from "fs";
import { join } from "path";
import { createHash } from "crypto";
import { z } from "zod";
import { workDocsDir } from "./layout";
import { citationText, requirementBlocks, sourceIds } from "./requirementFields";
import { sourceItems } from "./sourceTrace";
import { stagedDocumentProblems } from "./stagedChecks";
import type { Work } from "./work";

const ProjectionSchema = z.strictObject({
  schema: z.literal("agent-planning.work-documents"), schemaVersion: z.literal(1),
  phase: z.enum(["requirements", "design", "plan"]),
  status: z.enum(["ready", "needs-context", "needs-decision"]),
  documents: z.array(z.strictObject({ file: z.string(), content: z.string().max(131072) })).max(2),
});
const outputFiles = {
  analysis: ["01-requirements.md"], design: ["03-design.md", "04-functional.md"], plan: ["plan.json", "07-test-spec.md"],
} as const;
type Role = keyof typeof outputFiles;
const normalize = (text: string) => text.normalize("NFC").replace(/\s+/g, " ").trim();
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** 지시서의 기존 ID만 연결한다. 원문과 인용 본문은 바꾸지 않고 최종 sourceTrace 게이트로 누락을 검사한다. */
function linkSources(text: string, spec: string): string {
  const sources = sourceItems(spec), lines = text.split("\n");
  for (const block of requirementBlocks(text).reverse()) {
    if (block.sources.length) {
      const given = sourceIds(block.sources);
      if (given.invalid.length || !given.ids.length) throw new Error("요구 문서의 출처 ID 형식을 확인하세요.");
      continue; // 잘못 지정한 ID를 추측으로 고치지 않는다. sourceTrace가 그대로 거부한다.
    }
    const quotes = block.grounds.map(ground => normalize(citationText(ground.value))).filter(Boolean);
    const ids = sources.filter(source => quotes.some(quote => normalize(source.text).includes(quote))).map(source => source.id);
    if (ids.length) lines.splice(block.line, 0, `출처: ${[...new Set(ids)].join(", ")}`);
  }
  return lines.join("\n");
}

/**
 * 신뢰하는 호출자가 prepare-publication-acceptance로 검증한 workDocuments를 전달한다.
 * 실행·배정 인증이나 수신 저장 API가 아니다. 해당 역할의 문서만 투영하고 기존 완료 hook 게이트를 그대로 실행한다.
 * 디스크·계획 상태·질문·승인은 쓰지 않는다. 호출자는 이후 최신 배정/CAS와 원자적 저장을 별도로 연결해야 한다.
 */
export function preparePlanningWorkerDocuments(work: Work, role: Role, value: unknown) {
  const projection = ProjectionSchema.parse(value);
  const expectedPhase = role === "analysis" ? "requirements" : role;
  const expected = outputFiles[role];
  const problems: string[] = [];
  if (!work.active.planningVersion || work.active.phase !== role || projection.phase !== expectedPhase) problems.push("현재 계획 단계와 워커 문서 역할이 다릅니다.");
  if (projection.status !== "ready") problems.push("질문·자료 대기 결과를 완료 문서로 반영할 수 없습니다.");
  if (projection.documents.length !== expected.length || new Set(projection.documents.map(item => item.file)).size !== expected.length ||
      projection.documents.some(item => !(expected as readonly string[]).includes(item.file))) problems.push("배정된 출력 문서 전체를 정확히 한 번 전달해야 합니다.");
  const sourceDocumentsHash = hash(projection);
  if (problems.length) return { status: "blocked" as const, problems, documents: [], sourceDocumentsHash };
  const spec = readFileSync(join(work.repoRoot, work.active.spec), "utf8");
  const documents = projection.documents.map(item => ({ path: `${workDocsDir(work.active.id)}/${item.file}`,
    content: role === "analysis" ? linkSources(item.content, spec) : item.content }));
  problems.push(...stagedDocumentProblems(work, role, documents));
  return { status: problems.length ? "blocked" as const : "ready" as const, problems,
    documents: problems.length ? [] : documents, sourceDocumentsHash,
    preparedDocumentsHash: hash(documents), sourceSpecHash: hash(spec) };
}
