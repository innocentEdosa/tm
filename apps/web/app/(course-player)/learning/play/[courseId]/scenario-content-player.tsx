"use client";

import { useEffect, useMemo, useState } from "react";
import { Award, ArrowRight, Flag, RotateCcw } from "lucide-react";
import { Badge, Button } from "@tm/ui";
import type { Scenario, ScenarioOption } from "@/lib/course-api-types";

const MIN_HEIGHT = "min-h-[60vh]";
const DEFAULT_PASSING_SCORE_PERCENT = 70;
const OUTCOME_WEIGHT: Record<ScenarioOption["outcomeTier"], number> = { best: 100, acceptable: 50, poor: 0 };

interface PathStep {
  nodeId: string;
  option: ScenarioOption;
}

function scoreFromPath(path: PathStep[]): { scoreRaw: number; scoreMax: number; percent: number } {
  const scoreMax = path.length * 100;
  const scoreRaw = path.reduce((sum, step) => sum + OUTCOME_WEIGHT[step.option.outcomeTier], 0);
  const percent = scoreMax > 0 ? Math.round((scoreRaw / scoreMax) * 100) : 0;
  return { scoreRaw, scoreMax, percent };
}

/** Native learner-facing renderer for `type: "scenario"` content — replaces the earlier
 * self-authored-SCORM-package version. Walks the branching tree from `scenario.startNodeId`,
 * showing each step's situation + choices, then the chosen option's consequence before advancing (or
 * ending, when the picked option has no `nextNodeId`). On finishing, scores the path the learner
 * actually walked (`outcomeTier` weights: best=100/acceptable=50/poor=0, averaged) against
 * `scenario.passingScorePercent` (default 70) and reports it through the generic progress route via
 * `onComplete` — no SCORM `cmi.interactions`/`cmi.core.score` involved. */
export default function ScenarioContentPlayer({
  body,
  scenario,
  onComplete,
}: {
  body?: string;
  scenario?: Scenario;
  onComplete: (result: { passed: boolean; scoreRaw: number; scoreMax: number }) => void;
}) {
  const [currentNodeId, setCurrentNodeId] = useState<string | null>(scenario?.startNodeId ?? null);
  const [selectedOption, setSelectedOption] = useState<ScenarioOption | null>(null);
  const [path, setPath] = useState<PathStep[]>([]);
  const [reported, setReported] = useState(false);
  const [started, setStarted] = useState(false);

  const nodesById = useMemo(() => new Map((scenario?.nodes ?? []).map((n) => [n.id, n])), [scenario]);
  const currentNode = currentNodeId ? nodesById.get(currentNodeId) : undefined;
  const finished = started && !currentNode;
  const result = finished ? scoreFromPath(path) : null;

  useEffect(() => {
    if (!scenario || !result || reported) return;
    setReported(true);
    onComplete({ passed: result.percent >= (scenario.passingScorePercent ?? DEFAULT_PASSING_SCORE_PERCENT), scoreRaw: result.scoreRaw, scoreMax: result.scoreMax });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- fires once per finished path, not on every scenario/onComplete identity change
  }, [result, reported]);

  if (!scenario || scenario.nodes.length === 0) {
    return (
      <div className={`flex ${MIN_HEIGHT} items-center justify-center bg-slate-50 p-6 text-center text-sm text-muted`}>
        No scenario has been added to this lesson yet.
      </div>
    );
  }

  function pickOption(option: ScenarioOption) {
    setSelectedOption(option);
  }

  function continueToNext() {
    if (!currentNode || !selectedOption) return;
    setPath((prev) => [...prev, { nodeId: currentNode.id, option: selectedOption }]);
    setCurrentNodeId(selectedOption.nextNodeId ?? null);
    setSelectedOption(null);
  }

  function restart() {
    setCurrentNodeId(scenario!.startNodeId);
    setSelectedOption(null);
    setPath([]);
    setReported(false);
    setStarted(true);
  }

  return (
    <div className={`${MIN_HEIGHT} max-h-[70vh] overflow-y-auto bg-slate-50 p-6`}>
      <div className="mx-auto flex max-w-2xl flex-col gap-4">
        {!started && body && (
          <div className="rounded-xl border border-border bg-white p-5">
            <div className="rich-text-content" dangerouslySetInnerHTML={{ __html: body }} />
          </div>
        )}

        {!started && (
          <div className="flex justify-center">
            <Button onClick={() => setStarted(true)}>Begin scenario</Button>
          </div>
        )}

        {started && currentNode && (
          <div className="rounded-xl border border-border bg-white p-5">
            <p className="mb-4 text-primary">{currentNode.situation}</p>
            {!selectedOption ? (
              <div className="flex flex-col gap-2">
                {currentNode.options.map((option) => (
                  <button
                    key={option.id}
                    type="button"
                    onClick={() => pickOption(option)}
                    className="cursor-pointer rounded-lg border border-border px-3 py-2 text-left text-sm text-secondary hover:border-cta/40 hover:bg-cta/5 hover:text-primary"
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                <p className="rounded-lg bg-cta/5 p-3 text-sm text-secondary">{selectedOption.consequence}</p>
                <Button onClick={continueToNext} className="self-start">
                  Continue <ArrowRight className="h-4 w-4" />
                </Button>
              </div>
            )}
          </div>
        )}

        {finished && result && (
          <div className="flex flex-col items-center gap-3 rounded-xl border border-border bg-white p-6 text-center">
            <span className={`flex h-14 w-14 items-center justify-center rounded-full ${result.percent >= (scenario.passingScorePercent ?? DEFAULT_PASSING_SCORE_PERCENT) ? "bg-green-100 text-green-700" : "bg-amber-100 text-amber-700"}`}>
              {result.percent >= (scenario.passingScorePercent ?? DEFAULT_PASSING_SCORE_PERCENT) ? <Award className="h-7 w-7" /> : <Flag className="h-7 w-7" />}
            </span>
            <p className="text-base font-semibold text-primary">Scenario complete</p>
            <Badge variant={result.percent >= (scenario.passingScorePercent ?? DEFAULT_PASSING_SCORE_PERCENT) ? "success" : "warning"}>{result.percent}% of choices were best/acceptable</Badge>
            <button type="button" onClick={restart} className="mt-2 flex cursor-pointer items-center gap-1.5 text-sm font-medium text-cta hover:underline">
              <RotateCcw className="h-3.5 w-3.5" />
              Try again
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
