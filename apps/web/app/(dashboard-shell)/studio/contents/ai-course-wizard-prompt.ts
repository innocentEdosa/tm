import type { AiCourseWizardAnswers } from "./ai-course-wizard-types";

/**
 * Flattens the wizard's structured answers into one readable plain-text brief, since the backend
 * (`POST /tenant/ai/course-generation`) only accepts a free-text `prompt` today. Isolated in its own
 * file so it's a one-file deletion once a follow-up backend task accepts this structure directly
 * (assessment config → the existing standalone quiz-generation tool; format/tone/density →
 * generation instructions; certification → a new course field).
 */
export function buildPromptFromAnswers(answers: AiCourseWizardAnswers): string {
  const lines: string[] = [];

  lines.push(`Course topic: ${answers.topic.trim()}`);
  lines.push(`Audience: ${answers.audience.trim()}`);
  lines.push(`Learning objectives: ${answers.objectives.trim()}`);
  if (answers.duration) lines.push(`Target duration: ${answers.duration}`);

  if (answers.format) lines.push(`Preferred format: ${answers.format} (note: draft written lesson content regardless of format for now)`);

  if (answers.assessments !== "No") {
    lines.push(`Assessments: ${answers.assessments}`);
    if (answers.questionTypes.length > 0) lines.push(`Question types: ${answers.questionTypes.join(", ")}`);
    const questionCount = answers.questionCountPreset === "Custom" ? answers.questionCountCustom.trim() : answers.questionCountPreset;
    if (questionCount) lines.push(`Number of questions: ${questionCount}`);
    if (answers.passingScore.trim()) lines.push(`Passing score: ${answers.passingScore.trim()}%`);
    const attempts = answers.attemptsPreset === "Custom" ? answers.attemptsCustom.trim() : answers.attemptsPreset;
    if (attempts) lines.push(`Attempts allowed: ${attempts}`);
    lines.push(`Assessment feedback: ${answers.feedback}`);
  }

  if (answers.certification !== "No certificate") lines.push(`Certification: ${answers.certification}`);

  if (answers.aiCreativity.length > 0) lines.push(`AI creativity preferences: ${answers.aiCreativity.join(", ")}`);
  if (answers.additionalInstructions.trim()) lines.push(`Additional instructions: ${answers.additionalInstructions.trim()}`);
  if (answers.tone) lines.push(`Tone: ${answers.tone}`);
  lines.push(`Content density: ${answers.contentDensity}`);

  return lines.join("\n");
}
