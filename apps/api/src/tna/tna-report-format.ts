/** Plain-text form of a stored answer for report tallies (select/radio strings, arrays of strings or
 * `{ label }` entries). Empty string means "no answer". */
export function displayFieldValueForReport(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) {
    return value.map((v) => (v && typeof v === "object" && "label" in v ? String((v as { label: unknown }).label) : String(v))).join(", ");
  }
  return String(value).trim();
}
