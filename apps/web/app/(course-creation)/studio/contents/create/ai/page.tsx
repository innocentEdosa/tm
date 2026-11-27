import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getTenantSession } from "@/lib/tenant-session";
import { parseCourseSource } from "@/lib/course-source-context";
import AiQuestionnaireClient from "./ai-questionnaire-client";

/**
 * Full-page questionnaire for "Generate with AI" — replaces the old modal. Submitting it creates a
 * saved draft and moves on to `[draftId]`, where the outline is reviewed. Same route group as the
 * manual create page (`(course-creation)`, no dashboard chrome). `?trainingRequestId=` / `?tnaResponseId=…`
 * pre-fill the answers from an approved Training Request or TNA response.
 */
export default async function AiCreateCoursePage({
  searchParams,
}: {
  searchParams: Promise<{ trainingRequestId?: string; tnaExerciseId?: string; tnaAssignmentId?: string; tnaResponseId?: string }>;
}) {
  const params = await searchParams;
  const headerList = await headers();
  const subdomain = headerList.get("x-tenant-subdomain") ?? "";
  const session = await getTenantSession(subdomain);
  const permissions = session.authenticated && !session.mustChangePassword ? session.permissions : [];
  if (!permissions.includes("course.manage")) redirect("/studio/contents");

  return <AiQuestionnaireClient subdomain={subdomain} source={parseCourseSource(params) ?? null} />;
}
