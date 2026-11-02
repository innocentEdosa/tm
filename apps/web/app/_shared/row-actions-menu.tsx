"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MoreHorizontal } from "lucide-react";

export interface RowAction {
  label: string;
  onClick: () => void;
  danger?: boolean;
}

const ROW_ACTIONS_MENU_WIDTH = 170;
const MENU_GAP = 4;
const VIEWPORT_MARGIN = 8;

/** Contextual row menu for one TNA exercise, mirroring the portal-based, click-outside-to-close
 * pattern already established for Department/Business Objective row menus — just parameterized by
 * a plain action list instead of fixed Edit/Archive/Delete slots, since which actions are valid
 * depends on the exercise's own 5-state lifecycle (draft/active/closed/under_review have entirely
 * different legal next actions; committed has none).
 *
 * The menu is portaled to `document.body` (so a table's `overflow` can't clip it) and positioned
 * `fixed` from the button's own rectangle, which is re-measured on every scroll and resize so it stays
 * attached to the button as the page or any scrollable ancestor moves. It opens below the button, and
 * flips above it when the measured menu wouldn't fit between the button and the bottom of the viewport
 * (and there is more room above). */
export default function RowActionsMenu({ actions }: { actions: RowAction[] }) {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const reposition = useCallback(() => {
    const button = buttonRef.current;
    if (!button) return;
    const rect = button.getBoundingClientRect();
    // The real height once the menu has rendered; a per-item estimate for the very first frame.
    const menuHeight = menuRef.current?.offsetHeight ?? actions.length * 36 + 8;
    const spaceBelow = window.innerHeight - rect.bottom - VIEWPORT_MARGIN;
    const spaceAbove = rect.top - VIEWPORT_MARGIN;
    const openAbove = spaceBelow < menuHeight + MENU_GAP && spaceAbove > spaceBelow;
    const top = openAbove ? Math.max(VIEWPORT_MARGIN, rect.top - menuHeight - MENU_GAP) : rect.bottom + MENU_GAP;
    const left = Math.min(Math.max(VIEWPORT_MARGIN, rect.right - ROW_ACTIONS_MENU_WIDTH), window.innerWidth - ROW_ACTIONS_MENU_WIDTH - VIEWPORT_MARGIN);
    setPosition((previous) => (previous && previous.top === top && previous.left === left ? previous : { top, left }));
  }, [actions.length]);

  // Place the menu as soon as it exists (before paint), using its measured height.
  useLayoutEffect(() => {
    if (open) reposition();
  }, [open, reposition]);

  useEffect(() => {
    if (!open) return;
    function handleClickOutside(event: MouseEvent) {
      const target = event.target as Node;
      if (
        buttonRef.current &&
        !buttonRef.current.contains(target) &&
        menuRef.current &&
        !menuRef.current.contains(target)
      ) {
        setOpen(false);
      }
    }
    // Follow the button as the page — or any scrollable container the table sits in — scrolls.
    // `capture: true` is what catches scroll events from nested containers (they don't bubble).
    let frame = 0;
    function scheduleReposition() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(reposition);
    }
    document.addEventListener("mousedown", handleClickOutside);
    window.addEventListener("scroll", scheduleReposition, true);
    window.addEventListener("resize", scheduleReposition);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("mousedown", handleClickOutside);
      window.removeEventListener("scroll", scheduleReposition, true);
      window.removeEventListener("resize", scheduleReposition);
    };
  }, [open, reposition]);

  if (actions.length === 0) return null;

  return (
    <div data-row-actions>
      <button
        ref={buttonRef}
        type="button"
        aria-label="Row actions"
        aria-haspopup="menu"
        aria-expanded={open}
        className="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-secondary hover:bg-slate-100 hover:text-primary"
        onClick={() => setOpen((prev) => !prev)}
      >
        <MoreHorizontal className="h-4 w-4" />
      </button>
      {open &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            data-row-actions
            // Hidden for the single frame before the first measurement, so it never flashes in the wrong place.
            style={{ top: position?.top ?? 0, left: position?.left ?? 0, width: ROW_ACTIONS_MENU_WIDTH, visibility: position ? "visible" : "hidden" }}
            className="fixed z-50 rounded-lg border border-border bg-white py-1 shadow-card-md"
          >
            {actions.map((action) => (
              <button
                key={action.label}
                type="button"
                role="menuitem"
                className={`block w-full cursor-pointer px-3 py-2 text-left text-sm ${
                  action.danger ? "text-red-600 hover:bg-red-50" : "text-secondary hover:bg-slate-50 hover:text-primary"
                }`}
                onClick={() => {
                  setOpen(false);
                  action.onClick();
                }}
              >
                {action.label}
              </button>
            ))}
          </div>,
          document.body,
        )}
    </div>
  );
}
