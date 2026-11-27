"use client";

import { useState } from "react";
import { Sparkles, Loader2, RefreshCw } from "lucide-react";
import { Popover, PopoverMenuItem } from "./popover";
import { Toast } from "./toast";

/** The exact message `requireTenantUserSession()` sends on a 401 (`apps/api`'s
 * `tenant-auth/require-tenant-user-session.ts`) — every tenant-scoped fetch helper in this app
 * (`tenantFetch`) surfaces a non-ok response as `new Error(json.message)`, so this string is how a
 * stale/expired session surfaces here specifically, as opposed to any other failure. */
const NOT_AUTHENTICATED_MESSAGE = "Not authenticated";

export type AiFieldAssistMode = "generate" | "improve";

export interface AiFieldAssistProps {
  /** Whether the field currently holds content — gates the "silently overwrite nothing" rule: a
   * click generates straight into an empty field, but opens a Replace/Improve choice over
   * non-empty content instead of clobbering it outright. */
  hasValue: boolean;
  /** Called with the generated text once a request succeeds — the caller decides how to apply it
   * (`setState`, a `RichTextEditor` remount-with-new-key, splitting into an array, …); this
   * component never touches the field's value itself. */
  onApply: (suggestion: string) => void;
  /** Performs the actual request (a thin wrapper around this app's own API client) and resolves to
   * the suggestion text, or rejects with an `Error` whose `message` is shown inline next to the
   * field — except a `"Not authenticated"` message specifically, which surfaces as a toast
   * prompting the user to log back in instead (see `NOT_AUTHENTICATED_MESSAGE` below). Kept as an
   * injected function rather than this component owning `fetch` directly — this package has no
   * dependency on any app's API client, and the same handful of lines of fetch-wiring already
   * differ between e.g. `apps/web`'s tenant API and a future platform-admin caller. */
  generate: (mode: AiFieldAssistMode) => Promise<string>;
  /** The field's own human label (e.g. "description") — used in the hover tooltip's copy and the
   * button's accessible name. */
  label: string;
  /** Extra classes on the trigger button itself (size/position tweaks for a specific layout). */
  className?: string;
}

/**
 * Platform-Wide AI-Assisted Form Inputs — the one reusable "AI button" trigger, used identically by
 * `@tm/form-builder`'s `FieldGrid` (Form Builder-rendered fields) and by system-defined forms like
 * the course creation wizard (`apps/web`). Lives in `@tm/ui` rather than either of those because
 * it's the only place both can import from without one depending on the other.
 *
 * Deliberately a plain inline element, not a wrapper around the field — a caller places it directly
 * next to its own label text (e.g. `<div className="flex items-center gap-1.5"><label>Title</label>
 * <AiFieldAssist .../></div>`), which is what keeps it visually attached to the label it belongs to
 * regardless of how wide the actual input below happens to be. An earlier version absolutely
 * overlaid this over the whole label+input block, which read as floating in empty space on a
 * full-width field — positioning is the caller's job now, this is just the control itself.
 *
 * Knows nothing about HTTP, tenants, or form schemas — `generate`/`onApply` are the entire contract
 * with whatever's calling it, which is what makes this the single implementation for every eligible
 * field in the app rather than a per-form copy.
 */
export function AiFieldAssist({ hasValue, onApply, generate, label, className = "" }: AiFieldAssistProps) {
  const [status, setStatus] = useState<"idle" | "loading">("idle");
  const [error, setError] = useState<string | null>(null);
  // A stale/expired session gets its own, friendlier surface (a toast prompting the user to log
  // back in) rather than the raw "Not authenticated" string rendered inline next to the field —
  // that message means nothing to someone who just clicked a sparkle icon, and inline text next to
  // a small corner button is easy to miss entirely.
  const [showAuthToast, setShowAuthToast] = useState(false);

  async function run(mode: AiFieldAssistMode) {
    // Prevents a duplicate in-flight request (double-click, or a click while the replace/improve
    // menu's own async handler hasn't settled yet) — the button is also `disabled` while loading,
    // but that alone doesn't stop a click already queued before the disabled state took effect.
    if (status === "loading") return;
    setStatus("loading");
    setError(null);
    try {
      const suggestion = await generate(mode);
      onApply(suggestion);
    } catch (err) {
      // The field's own existing content is never touched on failure — only `onApply` (never
      // called here) can change it, so a failed/timed-out request leaves whatever was there
      // exactly as the user left it.
      if (err instanceof Error && err.message === NOT_AUTHENTICATED_MESSAGE) {
        setShowAuthToast(true);
      } else {
        setError(err instanceof Error ? err.message : "Couldn't generate a suggestion. Try again.");
      }
    } finally {
      setStatus("idle");
    }
  }

  const tooltipText = hasValue ? `Replace or improve ${label} with AI` : `Generate ${label} with AI`;

  const trigger = (
    <span className="group/ai-tooltip relative inline-flex">
      <button
        type="button"
        disabled={status === "loading"}
        aria-label={tooltipText}
        onClick={!hasValue ? () => run("generate") : undefined}
        className={`flex h-6 w-6 cursor-pointer items-center justify-center rounded-full border border-border bg-white text-cta shadow-sm transition hover:border-cta/40 hover:bg-cta/10 disabled:cursor-not-allowed disabled:opacity-60 ${className}`.trim()}
      >
        {status === "loading" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
      </button>
      {/* Custom tooltip, not a native `title` (too slow to appear, no control over styling) —
          pure CSS hover via Tailwind's `group`, no JS/portal needed since this never needs to
          escape a scroll/overflow container the way `Popover`'s own panel does. */}
      <span
        role="tooltip"
        className="pointer-events-none absolute left-1/2 top-full z-30 mt-2 w-max max-w-[200px] -translate-x-1/2 rounded-md bg-slate-900 px-2.5 py-1.5 text-center text-xs leading-snug text-white opacity-0 shadow-lg transition-opacity delay-150 duration-150 group-hover/ai-tooltip:opacity-100"
      >
        {tooltipText}
        <span className="absolute -top-1 left-1/2 h-2 w-2 -translate-x-1/2 rotate-45 bg-slate-900" />
      </span>
    </span>
  );

  return (
    <span className="inline-flex items-center">
      {hasValue ? (
        <Popover trigger={trigger} width={190} align="end">
          {(close) => (
            <>
              <PopoverMenuItem
                icon={<Sparkles className="h-3.5 w-3.5" />}
                title="Replace with AI"
                onClick={() => {
                  close();
                  void run("generate");
                }}
              />
              <PopoverMenuItem
                icon={<RefreshCw className="h-3.5 w-3.5" />}
                title="Improve with AI"
                onClick={() => {
                  close();
                  void run("improve");
                }}
              />
            </>
          )}
        </Popover>
      ) : (
        trigger
      )}
      {error && <span className="ml-2 text-xs text-red-600">{error}</span>}
      {showAuthToast && (
        <Toast variant="error" message="Your session has expired. Please log in again to use AI assistance." onDismiss={() => setShowAuthToast(false)} />
      )}
    </span>
  );
}
