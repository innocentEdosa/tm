/** Plain-text check for a rich-text field's "does it actually have content" gate — an empty
 * `RichTextEditor` can still hold non-empty-looking HTML (e.g. `"<p></p>"`), which would otherwise
 * make `AiFieldAssist` treat an empty field as already-filled and show the replace/improve menu
 * instead of generating straight in. Good enough for this one gate — not used for anything sent to
 * the AI itself (the backend does its own HTML stripping for the prompt). */
export function stripHtmlTags(html: string): string {
  return html.replace(/<[^>]*>/g, "").trim();
}

/** `objectives`/`requirements`-shaped fields are stored as `string[]` (one `RepeatableFieldList`
 * row each), but the AI backend only ever returns plain text (`field-assist-registry.ts`'s own
 * `responseFormat: "text"` instruction: "one item per line with no bullets or numbering") — this
 * turns that one block of text back into the array shape the field actually needs, stripping any
 * bullet/numbering the model added despite being asked not to. */
export function splitSuggestionToList(suggestion: string): string[] {
  const items = suggestion
    .split("\n")
    .map((line) => line.replace(/^[\s*•\-–]+|^\d+[.)]\s*/, "").trim())
    .filter((line) => line.length > 0);
  return items.length > 0 ? items : [suggestion.trim()];
}
