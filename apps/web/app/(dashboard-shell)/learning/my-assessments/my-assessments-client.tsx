"use client";

import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Award, FileQuestion, Search, Target, Timer } from "lucide-react";
import { PageHeader, Card, Badge, Button } from "@tm/ui";
import { SubdomainProvider, useSubdomain } from "@/lib/subdomain-context";
import { fetchStandaloneAssessments, fetchQuizDetailBatch, type StandaloneAssessmentRow, type QuizDetail } from "@/lib/quiz-api-client";

type SortOption = "newest" | "oldest" | "title";

const SORT_OPTIONS: { value: SortOption; label: string }[] = [
  { value: "newest", label: "Newest" },
  { value: "oldest", label: "Oldest" },
  { value: "title", label: "Title (A–Z)" },
];

function sortAssessments(rows: StandaloneAssessmentRow[], sortBy: SortOption): StandaloneAssessmentRow[] {
  const sorted = [...rows];
  switch (sortBy) {
    case "newest":
      return sorted.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    case "oldest":
      return sorted.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    case "title":
      return sorted.sort((a, b) => a.title.localeCompare(b.title));
  }
}

function AssessmentCard({ assessment, detail, onSelect }: { assessment: StandaloneAssessmentRow; detail: QuizDetail | undefined; onSelect: () => void }) {
  const attempted = !!detail && detail.attemptsUsed > 0;
  const noAttemptsLeft = !!detail && detail.attemptsRemaining === 0;

  return (
    <Card className="flex flex-col gap-3 p-5">
      <div className="flex items-start justify-between gap-3">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-cta/10 text-cta">
          <FileQuestion className="h-5 w-5" />
        </span>
        {detail?.lastAttempt && (
          <Badge variant={detail.lastAttempt.passed === false ? "danger" : detail.lastAttempt.passed ? "success" : "neutral"}>
            {detail.lastAttempt.passed === false ? "Not passed" : detail.lastAttempt.passed ? "Passed" : "Scored"}
          </Badge>
        )}
      </div>

      <div>
        <h3 className="line-clamp-2 text-sm font-semibold text-primary">{assessment.title}</h3>
        {assessment.description && <p className="mt-1 line-clamp-2 text-xs text-secondary">{assessment.description}</p>}
      </div>

      <div className="flex flex-wrap items-center gap-2 text-xs text-secondary">
        <span className="flex items-center gap-1">
          <FileQuestion className="h-3.5 w-3.5" />
          {assessment.questionCount} question{assessment.questionCount === 1 ? "" : "s"}
        </span>
        {detail?.settings.timeLimitMinutes && (
          <span className="flex items-center gap-1">
            <Timer className="h-3.5 w-3.5" />
            {detail.settings.timeLimitMinutes} min
          </span>
        )}
        {detail?.businessObjective && (
          <span className="flex items-center gap-1">
            <Target className="h-3.5 w-3.5" />
            {detail.businessObjective.title}
          </span>
        )}
      </div>

      {detail?.lastAttempt?.percentScore != null && (
        <p className="flex items-center gap-1.5 text-xs font-medium text-secondary">
          <Award className="h-3.5 w-3.5" />
          Last score: {detail.lastAttempt.percentScore}%
        </p>
      )}

      <Button variant={attempted ? "secondary" : "primary"} size="sm" className="mt-1 w-full" disabled={noAttemptsLeft} onClick={onSelect}>
        {noAttemptsLeft ? "No attempts left" : detail?.inProgressAttemptId ? "Resume" : attempted ? "Retake" : "Start assessment"}
      </Button>
    </Card>
  );
}

function MyAssessmentsInner() {
  const subdomain = useSubdomain();
  const [sortBy, setSortBy] = useState<SortOption>("newest");
  const [searchQuery, setSearchQuery] = useState("");

  const assessmentsQuery = useQuery({
    queryKey: ["my-assessments", subdomain],
    queryFn: () => fetchStandaloneAssessments(subdomain, { asLearner: true }),
  });
  const assessments = assessmentsQuery.data ?? [];
  const assessmentIds = useMemo(() => assessments.map((a) => a.id), [assessments]);

  // One batched request for every visible assessment's quiz detail, instead of one request PER
  // assessment — see quiz-api-client.ts's `fetchQuizDetailBatch` doc comment.
  const detailQuery = useQuery({
    queryKey: ["quiz-detail-batch", subdomain, assessmentIds.join(",")],
    queryFn: () => fetchQuizDetailBatch(assessmentIds, subdomain),
    enabled: assessmentIds.length > 0,
  });
  const detailById = useMemo(() => new Map(Object.entries(detailQuery.data ?? {})), [detailQuery.data]);

  const visible = useMemo(() => {
    const trimmedSearch = searchQuery.trim().toLowerCase();
    const filtered = assessments.filter((a) => !trimmedSearch || a.title.toLowerCase().includes(trimmedSearch));
    return sortAssessments(filtered, sortBy);
  }, [assessments, searchQuery, sortBy]);

  function goToAssessment(assessmentId: string) {
    window.open(`/learning/my-assessments/${assessmentId}`, "_blank", "noopener,noreferrer");
  }

  if (assessmentsQuery.isError) {
    return (
      <main className="px-4 py-6 md:px-8 md:py-8">
        <p className="banner-error">Couldn&apos;t load your assessments. Try refreshing.</p>
      </main>
    );
  }

  if (assessmentsQuery.isLoading) {
    return (
      <main className="flex min-h-[50vh] items-center justify-center px-8 py-8">
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-solid border-slate-300 border-t-transparent" />
      </main>
    );
  }

  return (
    <main className="px-4 py-6 md:px-8 md:py-8">
      <PageHeader title="My Assessments" subtitle="Quizzes and assessments assigned directly to you, outside of any course." />

      {assessments.length > 0 && (
        <div className="flex flex-wrap items-end gap-3 border-b border-border pb-6">
          <div className="relative max-w-md flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              type="search"
              className="field-input !pl-9"
              placeholder="Search assessments…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </div>
          <div>
            <label className="field-label" htmlFor="my-assessments-sort">
              Sort
            </label>
            <select id="my-assessments-sort" className="field-input" value={sortBy} onChange={(e) => setSortBy(e.target.value as SortOption)}>
              {SORT_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
        </div>
      )}

      {assessments.length === 0 ? (
        <div className="mt-8 rounded-lg border border-dashed border-border bg-white p-12 text-center">
          <p className="text-secondary">No assessments have been assigned to you yet.</p>
        </div>
      ) : (
        <div className="mt-6 grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3">
          {visible.map((assessment) => (
            <AssessmentCard key={assessment.id} assessment={assessment} detail={detailById.get(assessment.id)} onSelect={() => goToAssessment(assessment.id)} />
          ))}
          {visible.length === 0 && <p className="col-span-full py-8 text-center text-sm text-muted">No assessments match your search.</p>}
        </div>
      )}
    </main>
  );
}

export default function MyAssessmentsClient({ subdomain }: { subdomain: string }) {
  return (
    <SubdomainProvider subdomain={subdomain}>
      <MyAssessmentsInner />
    </SubdomainProvider>
  );
}
