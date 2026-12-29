import { describe, expect, it } from "vitest";
import { videoDelivery } from "../../src/ai/course-draft/generate";

describe("videoDelivery", () => {
  it("writes conversational and friendly courses like a coach, still with one speaker", () => {
    for (const tone of ["Conversational", "Friendly", "friendly"]) {
      const text = videoDelivery(tone);
      expect(text).toContain("conversational");
      expect(text).toContain("ONE speaker");
    }
  });
  it("defaults every other tone (or none) to a polished narration", () => {
    for (const tone of [null, "Formal", "Professional", "Technical"]) expect(videoDelivery(tone)).toContain("narration");
  });
});
