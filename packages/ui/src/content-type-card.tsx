"use client";

import type { ReactNode } from "react";

export interface ContentTypeCardProps {
  icon: ReactNode;
  iconBg: string;
  title: string;
  description: string;
  selected: boolean;
  onClick: () => void;
}

/**
 * Selectable option card used by every "create new X" method-picker modal (`create-course-menu.tsx`'s
 * type/method pickers, the Assessment Builder's "Create new assessment" picker) — icon badge, title,
 * description, and a `border-cta bg-cta/5` selected state. Extracted here so every picker shares one
 * implementation instead of hand-rolled duplicates drifting apart.
 */
export function ContentTypeCard({ icon, iconBg, title, description, selected, onClick }: ContentTypeCardProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex cursor-pointer flex-col items-start gap-2 rounded-lg border p-5 text-left transition-colors ${
        selected ? "border-cta bg-cta/5" : "border-border hover:bg-slate-50"
      }`}
    >
      <span className="flex items-center gap-3">
        <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-white ${iconBg}`}>{icon}</span>
        <span className="font-semibold text-primary">{title}</span>
      </span>
      <span className="text-sm text-muted">{description}</span>
    </button>
  );
}
