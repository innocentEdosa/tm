"use client";

import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Target, X, Search } from "lucide-react";
import { useSubdomain } from "@/lib/subdomain-context";
import { fetchBusinessObjectiveOptions } from "@/lib/quiz-api-client";

/**
 * Quiz & Assessment Module — optional, searchable link from a quiz to a Business Objective.
 * `GET /tenant/business-objectives` is gated by `business_objective.view`/`.manage`
 * (tenant-business-objectives-routes.ts); a `course.manage`-only admin without either simply sees a
 * graceful "you don't have access to browse objectives" state instead of an error, rather than the
 * picker silently failing.
 */
export default function BusinessObjectiveSelect({
  value,
  onChange,
  disabled,
}: {
  value: { id: string; title: string } | null;
  onChange: (objective: { id: string; title: string } | null) => void;
  disabled?: boolean;
}) {
  const subdomain = useSubdomain();
  const [query, setQuery] = useState("");
  const [isOpen, setIsOpen] = useState(false);

  const optionsQuery = useQuery({
    queryKey: ["business-objective-options", subdomain],
    queryFn: () => fetchBusinessObjectiveOptions(subdomain),
    enabled: isOpen,
    retry: false,
  });

  const filtered = useMemo(() => {
    const options = optionsQuery.data ?? [];
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) return options;
    return options.filter((o) => o.title.toLowerCase().includes(trimmed));
  }, [optionsQuery.data, query]);

  if (value) {
    return (
      <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-slate-50 px-4 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-cta/10 text-cta">
            <Target className="h-4 w-4" />
          </span>
          <span className="truncate text-sm font-medium text-primary">{value.title}</span>
        </div>
        {!disabled && (
          <button
            type="button"
            onClick={() => onChange(null)}
            className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-secondary hover:bg-slate-100"
            aria-label="Remove business objective"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="relative">
      <div className="relative">
        <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-disabled" />
        <input
          type="text"
          disabled={disabled}
          className="field-input pl-10"
          placeholder="Search business objectives…"
          value={query}
          onFocus={() => setIsOpen(true)}
          onChange={(e) => {
            setQuery(e.target.value);
            setIsOpen(true);
          }}
        />
      </div>
      {isOpen && (
        <>
          <div className="fixed inset-0 z-10" onClick={() => setIsOpen(false)} />
          <div className="absolute z-20 mt-1 max-h-64 w-full overflow-y-auto rounded-lg border border-border bg-white py-1 shadow-lg">
            {optionsQuery.isLoading ? (
              <p className="px-4 py-3 text-sm text-muted">Loading…</p>
            ) : optionsQuery.isError ? (
              <p className="px-4 py-3 text-sm text-muted">You don&apos;t have access to browse business objectives.</p>
            ) : filtered.length === 0 ? (
              <p className="px-4 py-3 text-sm text-muted">{query ? "No matching objectives." : "No business objectives yet."}</p>
            ) : (
              filtered.map((objective) => (
                <button
                  key={objective.id}
                  type="button"
                  className="block w-full cursor-pointer truncate px-4 py-2.5 text-left text-sm text-primary hover:bg-slate-50"
                  onClick={() => {
                    onChange(objective);
                    setQuery("");
                    setIsOpen(false);
                  }}
                >
                  {objective.title}
                </button>
              ))
            )}
          </div>
        </>
      )}
    </div>
  );
}
