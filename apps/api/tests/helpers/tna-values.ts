import { randomUUID } from "node:crypto";

/**
 * A complete, valid answer set for the seeded `tna_response` form (migration 0144 + later
 * additions) — every currently-required field, so a test that just needs a response to *submit*
 * doesn't have to know the form's shape. Pass `overrides` for the answers a test cares about.
 * `people_select` / `entity_select` values only need to be well-formed (the framework trusts the
 * consuming feature to send real ids), so random ids are fine.
 */
export function validTnaValues(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    skill_gap: "Spreadsheet skills",
    skill_gaps: "Needs spreadsheet training",
    priority: "Medium",
    affected_individuals: [{ type: "user", id: randomUUID(), label: "Someone" }],
    business_objective: randomUUID(),
    capability_importance: "Important",
    capability_needed_timeline: "0-3 months",
    development_beneficiaries: [{ type: "user", id: randomUUID(), label: "Someone" }],
    development_method: ["Formal Training"],
    expected_outcome: "Better reporting",
    future_capability_skill_required: "Advanced formulas",
    ...overrides,
  };
}
