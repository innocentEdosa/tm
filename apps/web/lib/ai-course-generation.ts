import { tenantFetch, uploadFileToPresignedUrl } from "./tenant-api-client";

/**
 * Client-side counterpart of `apps/api/src/ai/course-generation-routes.ts` — the "AI-Assisted
 * Generation" modal's real backing calls (`create-course-menu.tsx`). Kept separate from
 * `course-editor-adapter.ts`'s `CourseEditorApi` since every method there is scoped to an existing
 * `courseId`; generation instead *creates* one, with its own two-step upload-then-generate shape.
 * Tenant-only (`CourseEditorApi.supportsAiGeneration` gates the UI entry point off for platform
 * course-marketplace authoring) — always called with the tenant `subdomain`, never platform.
 */
export interface GenerateCourseParams {
  subdomain: string;
  /** Plain text or lightweight HTML from the rich-text prompt editor — the backend strips markup
   * before sending it to the model, so either is fine here. */
  prompt: string;
  /** The staged "supporting document" file, if the admin picked one — uploaded to a scratch storage
   * key first, then referenced by key in the generate call. `null` for a prompt-only request. */
  documentFile: File | null;
  /** Set when the wizard's "Video-based course" format was chosen — every lesson is generated as an
   * AI avatar video (via HeyGen, SCORM-wrapped) instead of a written article. Only ever sent `true`
   * when `fetchVideoGenerationConfigured` already confirmed a provider is configured; the backend
   * re-checks this itself regardless (`course-generation-routes.ts`'s own defense-in-depth). */
  videoMode?: boolean;
  /** Set when the wizard's "Interactive course" format was chosen — every lesson gets 3-6 hands-on
   * elements (click-to-reveal/matching/drag-and-drop/poll/knowledge-check/reflection), SCORM-wrapped
   * alongside its usual written content. No configuration gate needed (unlike `videoMode`) — this
   * has no external provider dependency, so it's always available. Mutually exclusive with
   * `videoMode` — the backend rejects a request with both set. */
  interactiveMode?: boolean;
  /** Set when the wizard's "Scenario-based course" format was chosen — every lesson becomes a real
   * branching decision tree (situations, choices, consequences, graded best/acceptable/poor
   * outcomes), SCORM-wrapped instead of a plain written article. No configuration gate needed (same
   * reasoning as `interactiveMode`). Mutually exclusive with both `videoMode` and `interactiveMode`
   * — the backend rejects a request with more than one set. */
  scenarioMode?: boolean;
}

export async function generateCourseFromAi({ subdomain, prompt, documentFile, videoMode, interactiveMode, scenarioMode }: GenerateCourseParams): Promise<{ courseId: string }> {
  let documentStorageKey: string | undefined;
  let documentContentType: string | undefined;

  if (documentFile) {
    const { data: upload } = await tenantFetch<{ data: { uploadUrl: string; storageKey: string } }>("/ai/course-generation/document-upload-url", {
      method: "POST",
      subdomain,
      body: { fileName: documentFile.name, contentType: documentFile.type, sizeBytes: documentFile.size },
    });
    await uploadFileToPresignedUrl(upload.uploadUrl, documentFile, documentFile.type);
    documentStorageKey = upload.storageKey;
    documentContentType = documentFile.type;
  }

  const { data } = await tenantFetch<{ data: { courseId: string } }>("/ai/course-generation", {
    method: "POST",
    subdomain,
    body: {
      prompt: prompt || undefined,
      documentStorageKey,
      documentContentType,
      videoMode: videoMode || undefined,
      interactiveMode: interactiveMode || undefined,
      scenarioMode: scenarioMode || undefined,
    },
  });
  return data;
}
