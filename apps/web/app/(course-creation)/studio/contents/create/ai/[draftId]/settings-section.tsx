"use client";

import type { CourseDraft } from "@/lib/ai-course-drafts";

const ASSESSMENT_MODE_LABEL = { none: "No quizzes", module: "A knowledge check after each module", final: "One final assessment" } as const;
const QUESTION_TYPE_LABEL: Record<string, string> = { multiple_choice: "Multiple choice", true_false: "True/False", scenario: "Scenario-based" };

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-1 gap-1 py-3 sm:grid-cols-[14rem_1fr] sm:gap-6">
      <dt className="text-sm font-medium text-secondary">{label}</dt>
      <dd className="whitespace-pre-line text-sm text-primary">{children}</dd>
    </div>
  );
}

/** Settings tab — the answers this draft was generated from. Read-only: the AI has already used
 * them, so changing one here would not change what was written. A different answer means a new draft. */
export default function SettingsSection({ draft }: { draft: CourseDraft }) {
  const { brief } = draft;
  const quizzes = brief.assessments.mode !== "none";
  return (
    <div className="mx-auto max-w-3xl pb-28">
      <div className="rounded-lg border border-border bg-white p-6 sm:p-8">
        <div className="mb-4">
          <h2 className="text-lg font-semibold text-primary">Generation settings</h2>
          <p className="mt-1 text-sm text-muted">The answers the AI used to write this course. They can&apos;t be changed now — start a new AI course to use different ones.</p>
        </div>
        <dl className="divide-y divide-border">
          <Row label="Topic">{brief.topic}</Row>
          <Row label="Audience">{brief.audience}</Row>
          <Row label="What learners should achieve">{brief.objectives}</Row>
          <Row label="Target duration">{brief.duration}</Row>
          <Row label="Format">{brief.format}</Row>
          <Row label="Quizzes">
            {ASSESSMENT_MODE_LABEL[brief.assessments.mode]}
            {quizzes && (
              <>
                {"\n"}
                {brief.assessments.questionCount} questions each · {brief.assessments.questionTypes.length > 0 ? brief.assessments.questionTypes.map((t) => QUESTION_TYPE_LABEL[t] ?? t).join(", ") : "Multiple choice, True/False"}
                {"\n"}
                Passing score: {brief.assessments.passingScorePercent !== undefined ? `${brief.assessments.passingScorePercent}%` : "not set"} · Attempts: {brief.assessments.maxAttempts ?? "unlimited"}
              </>
            )}
          </Row>
          <Row label="Tone">{brief.tone ?? "Not specified"}</Row>
          <Row label="Content density">{brief.contentDensity}</Row>
          {brief.aiCreativity.length > 0 && <Row label="Creative direction">{brief.aiCreativity.join("\n")}</Row>}
          {brief.additionalInstructions && <Row label="Additional instructions">{brief.additionalInstructions}</Row>}
          <Row label="Source material">{draft.hasSource ? `A document was used${draft.sourceTruncated ? " (it was longer than could be included, so the end was left out)" : ""}.` : "None"}</Row>
        </dl>
      </div>
    </div>
  );
}
