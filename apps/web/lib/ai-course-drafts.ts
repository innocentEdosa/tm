import { tenantFetch, uploadFileToPresignedUrl } from "./tenant-api-client";
import type { DeliveryMode, DurationUnit } from "./course-api-types";

/**
 * Client for `apps/api/src/ai/course-draft/routes.ts` — the save-and-resume AI course workflow
 * (questionnaire → outline → lessons → create). Every call is tenant-scoped via `subdomain`.
 */

export type DraftStatus = "outline_generating" | "outline_ready" | "content_generating" | "content_ready" | "creating" | "completed" | "failed";
export type LessonStatus = "pending" | "generating" | "ready" | "failed";
export type CourseKind = "article" | "video" | "interactive" | "scenario";

export interface DraftBrief {
  topic: string;
  audience: string;
  objectives: string;
  duration: string;
  format: string;
  assessments: { mode: "none" | "module" | "final"; questionTypes: string[]; questionCount: number; passingScorePercent?: number; maxAttempts?: number };
  aiCreativity: string[];
  additionalInstructions: string;
  tone: string | null;
  contentDensity: string;
}

export interface OutlineLesson {
  key: string;
  title: string;
  description: string;
  kind: "content" | "assessment";
}
export interface OutlineModule {
  key: string;
  title: string;
  description: string;
  lessons: OutlineLesson[];
}
export interface CourseOutline {
  title: string;
  description: string;
  category: string;
  subcategory: string;
  deliveryMode: DeliveryMode;
  duration: { value: number; unit: DurationUnit };
  learningObjectives: string[];
  requirements: string[];
  modules: OutlineModule[];
}

/** What the editor sends back: keys are optional so newly added items get one server-side. */
export interface OutlineEdit {
  title: string;
  description: string;
  category: string;
  subcategory: string;
  deliveryMode: DeliveryMode;
  /** Left out when the duration field is cleared — the server then falls back to the questionnaire's. */
  duration?: { value: number; unit: DurationUnit };
  learningObjectives: string[];
  requirements: string[];
  modules: { key?: string; title: string; description: string; lessons: { key?: string; title: string; description: string; kind: "content" | "assessment" }[] }[];
}

export interface QuizQuestion {
  type: "multiple_choice" | "true_false" | "scenario";
  text: string;
  choices?: string[];
  correctAnswer: string;
  explanation?: string;
}

export type LessonContent =
  | { kind: "article"; body: string }
  | { kind: "video"; script: string }
  | { kind: "interactive"; body: string; blocks: unknown[] }
  | { kind: "scenario"; body: string; scenario: unknown }
  | { kind: "assessment"; questions: QuizQuestion[] };

export interface DraftLessonSummary {
  status: LessonStatus;
  errorMessage: string | null;
  scriptApproved: boolean;
  hasContent: boolean;
}

export interface CourseDraft {
  id: string;
  title: string;
  status: DraftStatus;
  failedStage: "outline" | "content" | "create" | null;
  errorMessage: string | null;
  brief: DraftBrief;
  kind: CourseKind;
  outline: CourseOutline | null;
  /** The image chosen on the Overview tab (becomes the course's image on create), if any. */
  cover: { fileName: string } | null;
  coverUrl: string | null;
  hasSource: boolean;
  sourceTruncated: boolean;
  courseId: string | null;
  updatedAt: string;
  lessons: Record<string, DraftLessonSummary>;
}

export interface DraftListItem {
  id: string;
  title: string;
  status: DraftStatus;
  failedStage: string | null;
  updatedAt: string;
}

export interface DraftLessonDetail {
  key: string;
  status: LessonStatus;
  content: LessonContent | null;
  errorMessage: string | null;
  scriptApproved: boolean;
}

const base = "/ai/course-drafts";

export async function fetchDraftStatus(subdomain: string): Promise<{ videoConfigured: boolean }> {
  const { data } = await tenantFetch<{ data: { videoConfigured: boolean } }>(`${base}/status`, { subdomain });
  return data;
}

export interface VideoCostEstimate {
  model: { id: string; label: string };
  lessons: number;
  scenes: number;
  narrationSeconds: number;
  narrationCharacters: number;
  breakdown: { voiceUsd: number; clipsUsd: number; stillsUsd: number; narrationMixUsd: number; mergeUsd: number };
  videoUsd: number;
  planning: { inputTokens: number; outputTokens: number; totalTokens: number; costUsd: number | null };
  totalUsd: number;
}

export interface VideoBudgetStatus {
  budgetUsd: number | null;
  committedUsd: number;
  remainingUsd: number | null;
}

export interface DraftVideoEstimate {
  estimate: VideoCostEstimate;
  budget: VideoBudgetStatus;
  wouldExceed: boolean;
  lessonsCounted: number;
}

/** What this video course will cost to render, and where that sits against the tenant's monthly video budget. */
export async function fetchDraftVideoEstimate(subdomain: string, id: string): Promise<DraftVideoEstimate> {
  const { data } = await tenantFetch<{ data: DraftVideoEstimate }>(`${base}/${id}/video-estimate`, { subdomain });
  return data;
}

export async function listDrafts(subdomain: string): Promise<DraftListItem[]> {
  const { data } = await tenantFetch<{ data: DraftListItem[] }>(base, { subdomain });
  return data;
}

export async function fetchDraft(subdomain: string, id: string): Promise<CourseDraft> {
  const { data } = await tenantFetch<{ data: CourseDraft }>(`${base}/${id}`, { subdomain });
  return data;
}

export async function createDraft(subdomain: string, brief: DraftBrief, documentFile: File | null): Promise<{ id: string }> {
  let documentStorageKey: string | undefined;
  let documentContentType: string | undefined;
  if (documentFile) {
    const { data: upload } = await tenantFetch<{ data: { uploadUrl: string; storageKey: string } }>(`${base}/document-upload-url`, {
      method: "POST",
      subdomain,
      body: { fileName: documentFile.name, contentType: documentFile.type, sizeBytes: documentFile.size },
    });
    await uploadFileToPresignedUrl(upload.uploadUrl, documentFile, documentFile.type);
    documentStorageKey = upload.storageKey;
    documentContentType = documentFile.type;
  }
  const { data } = await tenantFetch<{ data: { id: string } }>(base, { method: "POST", subdomain, body: { brief, documentStorageKey, documentContentType } });
  return data;
}

export async function deleteDraft(subdomain: string, id: string): Promise<void> {
  await tenantFetch(`${base}/${id}`, { method: "DELETE", subdomain });
}

export async function saveOutline(subdomain: string, id: string, outline: OutlineEdit): Promise<CourseDraft> {
  const { data } = await tenantFetch<{ data: CourseDraft }>(`${base}/${id}/outline`, { method: "PUT", subdomain, body: outline });
  return data;
}

export async function regenerateOutline(subdomain: string, id: string, note: string): Promise<void> {
  await tenantFetch(`${base}/${id}/outline/regenerate`, { method: "POST", subdomain, body: { note } });
}

export async function generateContent(subdomain: string, id: string): Promise<void> {
  await tenantFetch(`${base}/${id}/content/generate`, { method: "POST", subdomain });
}

export async function fetchLesson(subdomain: string, id: string, key: string): Promise<DraftLessonDetail> {
  const { data } = await tenantFetch<{ data: DraftLessonDetail }>(`${base}/${id}/lessons/${key}`, { subdomain });
  return data;
}

export async function saveLesson(subdomain: string, id: string, key: string, content: LessonContent): Promise<void> {
  await tenantFetch(`${base}/${id}/lessons/${key}`, { method: "PATCH", subdomain, body: { content } });
}

export async function regenerateLesson(subdomain: string, id: string, key: string, note: string): Promise<void> {
  await tenantFetch(`${base}/${id}/lessons/${key}/regenerate`, { method: "POST", subdomain, body: { note } });
}

export async function setScriptApproved(subdomain: string, id: string, key: string, approved: boolean): Promise<void> {
  await tenantFetch(`${base}/${id}/lessons/${key}/approve`, { method: "POST", subdomain, body: { approved } });
}

export async function approveAllScripts(subdomain: string, id: string): Promise<{ approved: number }> {
  const { data } = await tenantFetch<{ data: { approved: number } }>(`${base}/${id}/lessons/approve-all`, { method: "POST", subdomain });
  return data;
}

export async function createCourseFromDraft(subdomain: string, id: string): Promise<{ courseId: string; videoLessons?: number }> {
  const { data } = await tenantFetch<{ data: { courseId: string; videoLessons?: number } }>(`${base}/${id}/create-course`, { method: "POST", subdomain });
  return data;
}

/** Uploads a new cover image to the draft: presigned slot, direct PUT to storage, then record it. */
export async function uploadDraftCover(subdomain: string, id: string, file: File): Promise<void> {
  const { data: slot } = await tenantFetch<{ data: { uploadUrl: string; storageKey: string } }>(`${base}/${id}/cover/upload-url`, {
    method: "POST",
    subdomain,
    body: { fileName: file.name, contentType: file.type, sizeBytes: file.size },
  });
  await uploadFileToPresignedUrl(slot.uploadUrl, file, file.type);
  await tenantFetch(`${base}/${id}/cover`, { method: "PUT", subdomain, body: { storageKey: slot.storageKey, fileName: file.name, contentType: file.type, sizeBytes: file.size } });
}

/** Picks an image already in the tenant's file library as the draft's cover. */
export async function reuseDraftCover(subdomain: string, id: string, sourceAttachmentId: string): Promise<void> {
  await tenantFetch(`${base}/${id}/cover/reuse`, { method: "POST", subdomain, body: { sourceAttachmentId } });
}
