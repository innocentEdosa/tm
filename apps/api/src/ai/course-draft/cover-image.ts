import type { FastifyBaseLogger } from "fastify";
import { ImageSearchService } from "../../images/image-search-service";
import { CourseService, type CourseServiceContext } from "../../courses/course-service";

/** Best-effort cover image for a freshly created course — same approach the one-shot generator
 * always used (first Unsplash hit for the title + category). Never throws: a missing or failing
 * image search must not fail a course that already exists; the admin can set one in the editor. */
export async function applyCoverImage(ctx: CourseServiceContext, course: { id: string; title: string }, categoryName: string | null, log: FastifyBaseLogger): Promise<void> {
  if (!ImageSearchService.isConfigured()) return;
  try {
    const searchResult = await ImageSearchService.search([course.title, categoryName].filter(Boolean).join(" "));
    const candidate = searchResult.ok ? searchResult.data[0] : undefined;
    if (!candidate) return;
    await ImageSearchService.trackSelection(candidate);
    const imageResult = await CourseService.setCourseImage(ctx, course.id, candidate);
    if (!imageResult.ok) log.warn({ courseId: course.id, error: imageResult.error }, "AI course draft: setCourseImage failed");
  } catch (err) {
    log.warn({ err, courseId: course.id }, "AI course draft: couldn't select a cover image — the course was still created");
  }
}
