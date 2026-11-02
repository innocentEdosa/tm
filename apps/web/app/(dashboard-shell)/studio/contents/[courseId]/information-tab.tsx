"use client";

import { useState } from "react";
import { useCourseEditorApi } from "@/lib/course-editor-context";
import CourseDetailsPanel from "./course-details-panel";
import CourseObjectivesPanel from "./course-objectives-panel";
import CourseAuthorsPanel from "./course-authors-panel";

type Section = "details" | "objectives" | "authors";

/** The Information top-tab: a left sub-nav for Course Details / Course Objectives / Course Authors —
 * "Course Authors" is omitted when `api.supportsAuthors` is false (platform courses have no
 * equivalent concept, spec 029 UI-reuse follow-up). */
export default function InformationTab({ courseId, readOnly }: { courseId: string; readOnly: boolean }) {
  const api = useCourseEditorApi();
  const [section, setSection] = useState<Section>("details");
  const sections: { id: Section; label: string }[] = [
    { id: "details", label: "Course Details" },
    { id: "objectives", label: "Course Objectives" },
    ...(api.supportsAuthors ? [{ id: "authors" as const, label: "Course Authors" }] : []),
  ];

  return (
    <div className="flex flex-col gap-4 lg:flex-row lg:gap-8">
      {/* Below desktop width the fixed 224px sub-nav column has nowhere near enough room next to
         real content (a 375px phone would leave ~120px for the panel) — stacks full-width above the
         panel instead, same list just laid out horizontally. Unchanged at lg: (>=1024px): `lg:w-56`
         restores the exact fixed-width vertical rail. */}
      <nav className="w-full shrink-0 lg:w-56">
        <ul className="flex gap-1 overflow-x-auto lg:flex-col">
          {sections.map((s) => (
            <li key={s.id} className="shrink-0 lg:shrink">
              <button
                type="button"
                className={`w-full cursor-pointer rounded-lg px-3 py-2 text-left text-sm font-medium whitespace-nowrap ${
                  section === s.id ? "bg-slate-100 text-primary" : "text-secondary hover:bg-slate-50"
                }`}
                onClick={() => setSection(s.id)}
              >
                {s.label}
              </button>
            </li>
          ))}
        </ul>
      </nav>
      <div className="flex-1 min-w-0">
        {section === "details" && <CourseDetailsPanel courseId={courseId} readOnly={readOnly} />}
        {section === "objectives" && <CourseObjectivesPanel courseId={courseId} readOnly={readOnly} />}
        {section === "authors" && api.supportsAuthors && <CourseAuthorsPanel courseId={courseId} readOnly={readOnly} />}
      </div>
    </div>
  );
}
