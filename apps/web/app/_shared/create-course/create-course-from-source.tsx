"use client";

import { useRouter } from "next/navigation";
import { FileText, Sparkles } from "lucide-react";
import { Modal, ContentTypeCard } from "@tm/ui";
import { capitalizeFirst } from "@/lib/capitalize-first";
import { courseSourceToQuery, type CourseSource } from "@/lib/course-source-context";

/**
 * "Create course" from an approved Training Request or TNA response: a method picker (create manually
 * / generate with AI), then the matching full page — both pre-filled from `source` (see
 * `lib/course-source-context.ts`). Open whenever `source` is non-null; `onClose` fires when the admin
 * dismisses it or leaves for the next page.
 *
 * Both choices are plain navigations carrying the source in the query string. The AI page loads the
 * request's details itself and pre-fills its questionnaire, so nothing has to be fetched or held
 * here (the old modal wizard needed to, because a modal unmounts its state when closed).
 */
export default function CreateCourseFromSource({
  source,
  sourceTitle,
  onClose,
}: {
  /** Kept for call-site compatibility — the target pages resolve the tenant themselves. */
  subdomain?: string;
  source: CourseSource | null;
  sourceTitle: string;
  onClose: () => void;
}) {
  const router = useRouter();

  function go(path: string) {
    if (!source) return;
    router.push(`${path}?${courseSourceToQuery(source)}`);
    onClose();
  }

  return (
    <Modal open={!!source} onClose={onClose} title={`Create a course from "${capitalizeFirst(sourceTitle)}"`} size="lg">
      <div className="flex flex-col gap-4">
        <p className="text-sm text-secondary">Either way, the course starts with the details from this item already filled in.</p>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <ContentTypeCard
            icon={<FileText className="h-4 w-4" />}
            iconBg="bg-emerald-600"
            title="Create manually"
            description="Set up course details, then build your curriculum"
            selected={false}
            onClick={() => go("/studio/contents/create")}
          />
          <ContentTypeCard
            icon={<Sparkles className="h-4 w-4" />}
            iconBg="bg-fuchsia-600"
            title="Generate with AI"
            description="Answer a few questions, review the outline, then the AI writes the lessons"
            selected={false}
            onClick={() => go("/studio/contents/create/ai")}
          />
        </div>
      </div>
    </Modal>
  );
}
