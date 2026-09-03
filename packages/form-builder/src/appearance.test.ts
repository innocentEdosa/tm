import { describe, expect, it } from "vitest";
import {
  isHexColor,
  getFieldAccentColor,
  resolveNamedOptionColor,
  colorStyles,
  withAlpha,
  NAMED_OPTION_COLORS,
} from "./appearance";
import type { FormField } from "./types/field";

function field(overrides: Partial<FormField>): FormField {
  return {
    id: "f1",
    fieldKey: "test_field",
    label: "Test Field",
    description: null,
    placeholder: null,
    fieldType: "radio",
    options: null,
    defaultValue: null,
    validation: null,
    isRequired: false,
    displayOrder: 0,
    layout: { colSpan: 12 },
    scope: "platform",
    isSystem: false,
    needsReview: false,
    ...overrides,
  };
}

describe("isHexColor", () => {
  it("accepts a 6-digit hex color", () => {
    expect(isHexColor("#3B82F6")).toBe(true);
  });

  it("accepts a 3-digit hex color", () => {
    expect(isHexColor("#f00")).toBe(true);
  });

  it("rejects a CSS color name", () => {
    expect(isHexColor("blue")).toBe(false);
  });

  it("rejects an rgb() string", () => {
    expect(isHexColor("rgb(59, 130, 246)")).toBe(false);
  });

  it("rejects a non-string value", () => {
    expect(isHexColor(undefined)).toBe(false);
    expect(isHexColor(null)).toBe(false);
    expect(isHexColor(42)).toBe(false);
  });

  it("rejects an empty string", () => {
    expect(isHexColor("")).toBe(false);
  });
});

describe("getFieldAccentColor — reads validation.appearance.accentColor", () => {
  it("returns null when validation is null (an old field with no appearance config)", () => {
    expect(getFieldAccentColor(field({ validation: null }))).toBeNull();
  });

  it("returns null when validation has no appearance key", () => {
    expect(getFieldAccentColor(field({ validation: { allowCustomOptions: true } }))).toBeNull();
  });

  it("returns the configured hex color, trimmed", () => {
    expect(getFieldAccentColor(field({ validation: { appearance: { accentColor: " #3B82F6 " } } }))).toBe("#3B82F6");
  });

  it("returns null for a malformed accentColor rather than throwing", () => {
    expect(getFieldAccentColor(field({ validation: { appearance: { accentColor: "not-a-color" } } }))).toBeNull();
  });
});

describe("resolveNamedOptionColor", () => {
  it("resolves every named palette entry to its hex value", () => {
    for (const [name, hex] of Object.entries(NAMED_OPTION_COLORS)) {
      expect(resolveNamedOptionColor(name)).toBe(hex);
    }
  });

  it("falls back to neutral for an unrecognized name", () => {
    expect(resolveNamedOptionColor("not-a-real-color")).toBe(NAMED_OPTION_COLORS.neutral);
  });

  it("falls back to neutral when undefined", () => {
    expect(resolveNamedOptionColor(undefined)).toBe(NAMED_OPTION_COLORS.neutral);
  });
});

describe("withAlpha", () => {
  it("converts a hex color to an rgba() string at the given alpha", () => {
    expect(withAlpha("#ff0000", 0.5)).toBe("rgba(255, 0, 0, 0.5)");
  });

  it("expands a 3-digit hex before converting", () => {
    expect(withAlpha("#f00", 0.5)).toBe("rgba(255, 0, 0, 0.5)");
  });
});

describe("colorStyles", () => {
  it("returns null when no color is configured — callers fall through to their default classes", () => {
    expect(colorStyles(null)).toBeNull();
    expect(colorStyles(undefined)).toBeNull();
  });

  it("returns solid/selectedPill/accentColor styles derived from the given hex", () => {
    const styles = colorStyles("#3B82F6");
    expect(styles).not.toBeNull();
    expect(styles!.solid).toEqual({ color: "#3B82F6", borderColor: "#3B82F6" });
    expect(styles!.accentColor).toEqual({ accentColor: "#3B82F6" });
    expect(styles!.selectedPill.borderColor).toContain("rgba(59, 130, 246,");
    expect(styles!.selectedPill.backgroundColor).toContain("rgba(59, 130, 246,");
  });
});
