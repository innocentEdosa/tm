"use client";

import type { QuizSettings } from "@/lib/course-api-types";

/** Mirrors `quiz-player.tsx`'s own built-in copy — shown as the placeholder here (and used at play
 * time) whenever an admin hasn't set a custom message, so a quiz always has a sensible result screen
 * with zero required configuration. */
export const DEFAULT_PASSED_MESSAGE = "Nice work — you've passed this quiz.";
export const DEFAULT_FAILED_MESSAGE = "Review the questions below and give it another go when you're ready.";

/** Result Screen — lets an admin customize the learner-facing Passed/Failed message shown at the end
 * of a quiz attempt (`quiz-player.tsx`'s `ResultScreen`). Both fields are optional: left blank, the
 * default copy above is used, so this section is entirely skippable. */
export default function ResultScreenSection({ settings, onChange }: { settings: QuizSettings; onChange: (settings: QuizSettings) => void }) {
  const resultMessages = settings.resultMessages ?? {};

  function patch(fields: Partial<{ passed: string; failed: string }>) {
    onChange({ ...settings, resultMessages: { ...resultMessages, ...fields } });
  }

  return (
    <div className="grid max-w-md grid-cols-1 gap-4">
      <p className="field-hint mt-0">Shown to a learner after they submit this quiz. Leave either blank to use the default message.</p>
      <div>
        <label className="field-label" htmlFor="result-passed-message">
          Passed message
        </label>
        <textarea
          id="result-passed-message"
          className="field-input"
          rows={2}
          value={resultMessages.passed ?? ""}
          onChange={(e) => patch({ passed: e.target.value || undefined })}
          placeholder={DEFAULT_PASSED_MESSAGE}
        />
      </div>
      <div>
        <label className="field-label" htmlFor="result-failed-message">
          Failed message
        </label>
        <textarea
          id="result-failed-message"
          className="field-input"
          rows={2}
          value={resultMessages.failed ?? ""}
          onChange={(e) => patch({ failed: e.target.value || undefined })}
          placeholder={DEFAULT_FAILED_MESSAGE}
        />
      </div>
    </div>
  );
}
