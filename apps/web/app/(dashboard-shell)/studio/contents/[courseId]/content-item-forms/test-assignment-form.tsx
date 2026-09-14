"use client";

import { useState } from "react";
import { Card } from "@tm/ui";
import { type ContentItemTarget, type ContentItemType, type ContentItem } from "@/lib/course-api-types";
import { useAutoSaveContentItem } from "./use-autosave-content-item";
import { FormCloseButton, LessonDetailsSection, LessonResourcesSection, SectionHeading } from "./lesson-form-sections";

/** Shared shell for the `test` and `assignment` placeholder-shell types — Lesson Details
 * (title/description) and Lesson Resources; no extra payload fields for Lesson Content (spec
 * FR-018, no real quiz/assessment question-builder in this spec, matching spec 024's own
 * "placeholder-shell assessments" precedent — Lesson Resources is where a real question set or
 * rubric would be attached instead). Autosaves as a draft (no submit button) once a title is
 * present. Pass `editingItem` to edit an already-saved test/assignment instead of authoring a new
 * one. */
export default function TestAssignmentForm({
  courseId,
  type,
  target,
  onClose,
  onCreated,
  editingItem,
}: {
  courseId: string;
  type: Extract<ContentItemType, "test" | "assignment">;
  target: ContentItemTarget;
  onClose: () => void;
  onCreated?: (id: string) => void;
  editingItem?: ContentItem;
}) {
  const [title, setTitle] = useState(editingItem?.title ?? "");
  const [description, setDescription] = useState(editingItem?.description ?? "");
  const { savedItemId, scheduleSave } = useAutoSaveContentItem(courseId, target, onCreated, editingItem?.id);
  const label = type === "test" ? "test" : "assignment";

  const [titleTouched, setTitleTouched] = useState(false);
  const titleError = titleTouched && !title.trim() ? "Title is required" : undefined;

  function save(next: { title: string; description: string }) {
    if (!next.title.trim()) return; // don't save while invalid — surfaced as titleError once touched
    scheduleSave({ type, title: next.title, description: next.description || undefined, payload: {} });
  }

  return (
    <Card className="relative">
      <FormCloseButton onClose={onClose} />

      <LessonDetailsSection
        title={title}
        onTitleChange={(value) => {
          setTitle(value);
          save({ title: value, description });
        }}
        onTitleBlur={() => setTitleTouched(true)}
        titleError={titleError}
        description={description}
        onDescriptionChange={(value) => {
          setDescription(value);
          save({ title, description: value });
        }}
      />

      <SectionHeading>Lesson Content</SectionHeading>
      <p className="text-sm text-muted">
        No question builder for a {label} yet — attach a question set, answer key, or rubric under Lesson Resources below.
      </p>

      <LessonResourcesSection contentItemId={savedItemId} />
    </Card>
  );
}
