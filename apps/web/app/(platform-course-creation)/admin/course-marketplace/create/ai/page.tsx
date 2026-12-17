import AiQuestionnaireClient from "@/app/(course-creation)/studio/contents/create/ai/ai-questionnaire-client";
import { PLATFORM_WORKSPACE_SUBDOMAIN } from "@/lib/studio-mode";

export default function PlatformAiCreateCoursePage() {
  return <AiQuestionnaireClient subdomain={PLATFORM_WORKSPACE_SUBDOMAIN} source={null} />;
}
