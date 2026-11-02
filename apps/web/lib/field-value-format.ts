/** Plain-text rendering of a stored form-field value (select/multiselect arrays, people_select
 * entries `{ label }`, numbers, …) — shared by everything that needs a human-readable answer outside
 * the form renderer itself (course pre-fill, record export). */
export function displayFieldValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) {
    return value
      .map((entry) => (entry && typeof entry === "object" && "label" in entry ? String((entry as { label: unknown }).label) : String(entry)))
      .join(", ");
  }
  return String(value).trim();
}
