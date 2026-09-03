import { tenantFetch } from "./tenant-api-client";

/**
 * Quiz & Assessment Module — resolves a `file_attachments` id to a short-lived presigned URL for
 * actually displaying it (an `<img>`/`<video>`/`<audio>` `src`). Shared by the assessment builder's
 * own media previews and the learner-facing `QuizPlayer` — both only ever hold an attachment id (in
 * `AssessmentQuestion.imageAttachmentId` etc.), never a durable URL, mirroring how `LessonResourcesSection`
 * and the video-lesson player already resolve a lesson resource/video the same way.
 */
export async function fetchAttachmentDownloadUrl(attachmentId: string, subdomain: string): Promise<string> {
  const { data } = await tenantFetch<{ data: { downloadUrl: string } }>(`/attachments/${attachmentId}/download-url`, { subdomain });
  return data.downloadUrl;
}
