"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Search, Users, CheckCircle2, Clock, Circle, Trophy, ChevronRight } from "lucide-react";
import { Badge, Input, Pagination } from "@tm/ui";
import { useSubdomain } from "@/lib/subdomain-context";
import { fetchQuizResults, fetchQuizAttempt, type QuizResultsLearnerRow } from "@/lib/quiz-api-client";

const PAGE_SIZE = 10;

function StatCard({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-lg border border-border bg-white px-4 py-3.5">
      <p className="text-caption">{label}</p>
      <p className="text-display mt-1 text-[1.5rem]!">{value}</p>
      {hint && <p className="text-body-sm mt-0.5">{hint}</p>}
    </div>
  );
}

function StatusBadge({ status }: { status: QuizResultsLearnerRow["status"] }) {
  if (status === "completed") return <Badge variant="success">Completed</Badge>;
  if (status === "in_progress") return <Badge variant="warning">In progress</Badge>;
  return <Badge variant="neutral">Not started</Badge>;
}

function AttemptDrawer({ attemptId, onClose }: { attemptId: string; onClose: () => void }) {
  const subdomain = useSubdomain();
  const attemptQuery = useQuery({ queryKey: ["admin-quiz-attempt", attemptId, subdomain], queryFn: () => fetchQuizAttempt(attemptId, subdomain) });
  const attempt = attemptQuery.data;

  return (
    <div className="fixed inset-0 z-40 flex justify-end bg-slate-900/40" onClick={onClose}>
      <div className="flex h-full w-full max-w-lg flex-col overflow-y-auto bg-white p-6" onClick={(e) => e.stopPropagation()}>
        {!attempt ? (
          <p className="text-sm text-muted">Loading…</p>
        ) : (
          <div className="flex flex-col gap-5">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-h2">Attempt {attempt.attemptNumber}</p>
                <p className="text-body-sm mt-0.5">Submitted {attempt.submittedAt ? new Date(attempt.submittedAt).toLocaleString() : "—"}</p>
              </div>
              <Badge variant={attempt.passed === false ? "danger" : attempt.passed ? "success" : "neutral"}>
                {attempt.passed === false ? "Failed" : attempt.passed ? "Passed" : "Scored"}
              </Badge>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <StatCard label="Score" value={`${attempt.earnedPoints ?? 0}/${attempt.totalPoints ?? 0}`} />
              <StatCard label="Percentage" value={`${attempt.percentScore ?? 0}%`} />
              <StatCard label="Passing score" value={attempt.passingScorePercent != null ? `${attempt.passingScorePercent}%` : "—"} />
            </div>

            <div className="flex flex-col gap-3">
              {attempt.questions.map((question, index) => {
                const response = attempt.responses.find((r) => r.questionId === question.id);
                return (
                  <div key={question.id ?? index} className="rounded-lg border border-border p-4">
                    <div className="flex items-start justify-between gap-3">
                      <p className="text-sm font-medium text-primary">
                        {index + 1}. {question.text}
                      </p>
                      {response?.isCorrect ? (
                        <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
                      ) : (
                        <Circle className="h-4 w-4 shrink-0 text-red-400" />
                      )}
                    </div>
                    <p className="text-body-sm mt-2">
                      Learner&apos;s answer: <span className="font-medium text-primary">{response?.selectedAnswer ?? "(no answer)"}</span>
                    </p>
                    {!response?.isCorrect && <p className="text-body-sm">Correct answer: <span className="font-medium text-primary">{question.correctAnswer}</span></p>}
                    <p className="text-body-sm mt-0.5">{response?.pointsEarned ?? 0} / {question.points ?? 1} points</p>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export default function QuizResultsPanel({ contentItemId }: { contentItemId: string }) {
  const subdomain = useSubdomain();
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [openAttemptId, setOpenAttemptId] = useState<string | null>(null);

  const resultsQuery = useQuery({ queryKey: ["quiz-results", contentItemId, subdomain], queryFn: () => fetchQuizResults(contentItemId, subdomain) });

  if (resultsQuery.isLoading) {
    return <p className="text-sm text-muted">Loading results…</p>;
  }
  if (resultsQuery.isError || !resultsQuery.data) {
    return <p className="banner-error">Couldn&apos;t load results for this quiz.</p>;
  }

  const { summary, learners } = resultsQuery.data;
  const filtered = learners.filter((l) => l.user.fullName.toLowerCase().includes(search.toLowerCase()) || l.user.email.toLowerCase().includes(search.toLowerCase()));
  const paged = filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  return (
    <div className="flex flex-col gap-5">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <StatCard label="Assigned" value={String(summary.assignedCount)} hint={`${summary.notStartedCount} not started`} />
        <StatCard label="Completed" value={String(summary.completedCount)} hint={`${summary.inProgressCount} in progress`} />
        <StatCard label="Avg. score" value={summary.averagePercentScore != null ? `${summary.averagePercentScore}%` : "—"} />
        <StatCard label="Pass rate" value={summary.passRate != null ? `${summary.passRate}%` : "—"} />
      </div>

      {learners.length === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border py-10 text-center">
          <Users className="h-6 w-6 text-disabled" />
          <p className="text-sm font-medium text-primary">No one is assigned to this quiz yet</p>
          <p className="text-body-sm">Assign this course to learners to see results here.</p>
        </div>
      ) : (
        <>
          <Input
            type="text"
            prefixIcon={<Search className="h-4 w-4" aria-hidden="true" />}
            placeholder="Search learners…"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(1);
            }}
          />

          <div className="overflow-x-auto rounded-lg border border-border">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-border bg-slate-50 text-xs font-semibold tracking-wide text-secondary uppercase">
                <tr>
                  <th className="px-4 py-2.5">Learner</th>
                  <th className="px-4 py-2.5">Status</th>
                  <th className="px-4 py-2.5">Attempts</th>
                  <th className="px-4 py-2.5">Best score</th>
                  <th className="px-4 py-2.5" />
                </tr>
              </thead>
              <tbody>
                {paged.map((learner) => (
                  <tr
                    key={learner.user.id}
                    className={`border-b border-border last:border-b-0 ${learner.latestAttemptId ? "cursor-pointer hover:bg-slate-50" : ""}`}
                    onClick={() => learner.latestAttemptId && setOpenAttemptId(learner.latestAttemptId)}
                  >
                    <td className="px-4 py-3">
                      <p className="font-medium text-primary">{learner.user.fullName}</p>
                      <p className="text-body-sm">{learner.user.email}</p>
                    </td>
                    <td className="px-4 py-3">
                      <StatusBadge status={learner.status} />
                    </td>
                    <td className="px-4 py-3 text-secondary">{learner.attemptsCount || (learner.status === "in_progress" ? <Clock className="h-4 w-4" /> : "—")}</td>
                    <td className="px-4 py-3">
                      {learner.bestPercentScore != null ? (
                        <span className={`flex items-center gap-1.5 font-medium ${learner.bestPassed === false ? "text-danger" : "text-primary"}`}>
                          {learner.bestPassed && <Trophy className="h-3.5 w-3.5 text-amber-500" />}
                          {learner.bestPercentScore}%
                        </span>
                      ) : (
                        <span className="text-secondary">—</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right">{learner.latestAttemptId && <ChevronRight className="ml-auto h-4 w-4 text-disabled" />}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {filtered.length > PAGE_SIZE && (
            <Pagination page={page} pageSize={PAGE_SIZE} total={filtered.length} onPageChange={setPage} />
          )}
        </>
      )}

      {openAttemptId && <AttemptDrawer attemptId={openAttemptId} onClose={() => setOpenAttemptId(null)} />}
    </div>
  );
}
