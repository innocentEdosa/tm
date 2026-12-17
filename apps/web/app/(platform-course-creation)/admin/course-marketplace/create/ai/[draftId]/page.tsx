import AiDraftWorkspaceClient from "@/app/(course-creation)/studio/contents/create/ai/[draftId]/ai-draft-workspace-client";
import { PLATFORM_WORKSPACE_SUBDOMAIN } from "@/lib/studio-mode";

export default async function PlatformAiDraftPage({ params }: { params: Promise<{ draftId: string }> }) {
  const { draftId } = await params;
  return <AiDraftWorkspaceClient subdomain={PLATFORM_WORKSPACE_SUBDOMAIN} draftId={draftId} />;
}
