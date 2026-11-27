import { describe, expect, it } from "vitest";
import { stripHtmlTags, splitSuggestionToList } from "./ai-suggestion-format";

describe("stripHtmlTags — AiFieldAssist's empty-vs-filled gate for rich-text fields", () => {
  it("treats real content as non-empty", () => {
    expect(stripHtmlTags("<p>Hello world</p>")).toBe("Hello world");
  });

  it("treats an editor's own empty-paragraph markup as empty", () => {
    expect(stripHtmlTags("<p></p>")).toBe("");
    expect(stripHtmlTags("")).toBe("");
  });
});

describe("splitSuggestionToList — turns a plain-text AI suggestion into a RepeatableFieldList array", () => {
  it("splits one item per line", () => {
    expect(splitSuggestionToList("Identify common threats\nRecognize phishing attempts")).toEqual(["Identify common threats", "Recognize phishing attempts"]);
  });

  it("strips bullet/numbering the model added despite being asked not to", () => {
    expect(splitSuggestionToList("- Item one\n* Item two\n1. Item three\n2) Item four")).toEqual(["Item one", "Item two", "Item three", "Item four"]);
  });

  it("drops blank lines", () => {
    expect(splitSuggestionToList("Item one\n\n\nItem two")).toEqual(["Item one", "Item two"]);
  });

  it("a single-line suggestion with no newlines still becomes a one-item array, never an empty array", () => {
    expect(splitSuggestionToList("Just one objective")).toEqual(["Just one objective"]);
  });

  it("never returns an empty array even for odd input, so a field is never silently cleared", () => {
    expect(splitSuggestionToList("   ")).toEqual(["   ".trim()]);
  });
});
