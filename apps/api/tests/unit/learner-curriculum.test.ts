import { describe, expect, it } from "vitest";
import { filterToLearnerVisible } from "../../src/courses/learner-curriculum";

describe("filterToLearnerVisible", () => {
  const modules = [
    { id: "m-pub", status: "published" },
    { id: "m-draft", status: "draft" },
    { id: "m-arch", status: "archived" },
  ];
  const items = [
    { id: "a", moduleId: "m-pub", status: "published" },
    { id: "b", moduleId: "m-pub", status: "draft" },
    { id: "c", moduleId: "m-draft", status: "published" },
    { id: "d", moduleId: "m-arch", status: "published" },
    { id: "e", moduleId: null, status: "published" },
    { id: "f", moduleId: null, status: "draft" },
  ];

  it("shows only published modules and, in them, only published lessons", () => {
    const result = filterToLearnerVisible(modules, items);
    expect(result.modules.map((m) => m.id)).toEqual(["m-pub"]);
    // "c" is published but its module is a draft, so it is hidden along with the module.
    expect(result.items.map((i) => i.id)).toEqual(["a", "e"]);
  });
});
