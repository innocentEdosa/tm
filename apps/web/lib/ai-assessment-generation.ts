import { tenantFetch, uploadFileToPresignedUrl } from "./tenant-api-client";
import type { AssessmentQuestionType } from "./course-api-types";

/**
 * Client-side counterpart of `apps/api/src/ai/assessment-generation-routes.ts` — the Assessment
 * Builder's "Create new assessment" modal's "Create with AI"/"Generate from document" cards
 * (`create-assessment-menu.tsx`), plus the assessment list page's own "is anything still generating"
 * check (`assessment-builder-client.tsx`).
 *
 * "Reload during generation looks like it silently failed" fix: `POST /ai/assessment-generation` now
 * replies almost immediately with `{ jobId }` rather than waiting out the whole AI call — the actual
 * generation happens as a durable background job on the server. `pollAssessmentGenerationJob` below is
 * the one place that turns a `jobId` into the eventual `{ assessmentId }` result (or a thrown error),
 * shared by both the modal's own generate flow AND the list page's "pick up a job that's still running
 * from before a reload" flow, so there's exactly one polling implementation, not two.
 */
export type AssessmentGenerationJobStatus = "pending" | "succeeded" | "failed";

export interface AssessmentGenerationJobResult {
  status: AssessmentGenerationJobStatus;
  /** The created assessment's id, once `status` is `"succeeded"`. */
  resultId: string | null;
  errorMessage: string | null;
}

export interface AssessmentGenerationJobSummary extends AssessmentGenerationJobResult {
  id: string;
  createdAt: string;
}

const POLL_INTERVAL_MS = 2000;
/** A generation stuck pending past this is surfaced as "still working, check back" rather than polled
 * forever — the job itself isn't abandoned server-side (this is purely how long the browser tab
 * bothers waiting on it before telling the admin to go look at the list instead). */
const POLL_TIMEOUT_MS = 5 * 60 * 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Polls `GET /ai/assessment-generation/jobs/:jobId` until it resolves to `succeeded` (returns the
 * created assessment's id) or `failed` (throws the job's own `errorMessage`). Safe to call again later
 * for the same `jobId` — e.g. the list page picking a job back up after a reload — since it's just
 * reading server-persisted state, not consuming anything. */
export async function pollAssessmentGenerationJob(jobId: string, subdomain: string): Promise<{ assessmentId: string }> {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const { data } = await tenantFetch<{ data: AssessmentGenerationJobResult }>(`/ai/assessment-generation/jobs/${jobId}`, { subdomain });
    if (data.status === "succeeded") {
      return { assessmentId: data.resultId! };
    }
    if (data.status === "failed") {
      throw new Error(data.errorMessage || "Assessment generation failed.");
    }
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error("This is taking longer than expected — it's still working in the background. Check the assessment list shortly.");
}

/** The list page's own mount-time check (`assessment-builder-client.tsx`) — "is there a generation
 * still in flight for me, possibly started before a reload." Scoped server-side to the requesting
 * admin's own jobs (never another admin's), capped small since this should normally return 0 or 1. */
export async function fetchPendingAssessmentGenerationJobs(subdomain: string): Promise<AssessmentGenerationJobSummary[]> {
  const { data } = await tenantFetch<{ data: AssessmentGenerationJobSummary[] }>("/ai/assessment-generation/jobs?status=pending", { subdomain });
  return data;
}

export interface GenerateAssessmentFromPromptParams {
  subdomain: string;
  /** Plain text or lightweight HTML from the rich-text prompt editor — the backend strips markup
   * before sending it to the model, so either is fine here. */
  prompt: string;
}

export async function generateAssessmentFromPrompt({ subdomain, prompt }: GenerateAssessmentFromPromptParams): Promise<{ assessmentId: string }> {
  const { data } = await tenantFetch<{ data: { jobId: string } }>("/ai/assessment-generation", {
    method: "POST",
    subdomain,
    body: { prompt },
  });
  return pollAssessmentGenerationJob(data.jobId, subdomain);
}

export interface GenerateAssessmentFromDocumentParams {
  subdomain: string;
  documentFile: File;
  /** Approximate target — the backend only ever asks the model for "approximately N", never a hard
   * guarantee. Must be an integer 1–30 (the same 1–30 cap `generate_standalone_assessment`'s own
   * question-set schema enforces server-side); omit for the model's own default count. */
  questionCount?: number;
  /** A bias, not an exclusive filter — the model may still include other types if the document calls
   * for it. Omit (or leave empty) for the model's own default mix. */
  preferredQuestionTypes?: AssessmentQuestionType[];
}

export async function generateAssessmentFromDocument({
  subdomain,
  documentFile,
  questionCount,
  preferredQuestionTypes,
}: GenerateAssessmentFromDocumentParams): Promise<{ assessmentId: string }> {
  const { data: upload } = await tenantFetch<{ data: { uploadUrl: string; storageKey: string } }>("/ai/assessment-generation/document-upload-url", {
    method: "POST",
    subdomain,
    body: { fileName: documentFile.name, contentType: documentFile.type, sizeBytes: documentFile.size },
  });
  await uploadFileToPresignedUrl(upload.uploadUrl, documentFile, documentFile.type);

  const { data } = await tenantFetch<{ data: { jobId: string } }>("/ai/assessment-generation", {
    method: "POST",
    subdomain,
    body: { documentStorageKey: upload.storageKey, documentContentType: documentFile.type, questionCount, preferredQuestionTypes },
  });
  return pollAssessmentGenerationJob(data.jobId, subdomain);
}
