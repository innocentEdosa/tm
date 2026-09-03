import { describe, expect, it } from "vitest";
import { buildCoursePreviewSections } from "./course-api-types";
import type { Curriculum, CourseModule, ContentItem, UserRef } from "./course-api-types";

const NO_USER: UserRef | null = null;

function contentItem(overrides: Partial<ContentItem> & Pick<ContentItem, "id" | "type" | "title">): ContentItem {
  return {
    description: null,
    payload: {},
    status: "published",
    businessObjectiveId: null,
    createdBy: NO_USER,
    createdAt: "2026-01-01T00:00:00Z",
    updatedBy: NO_USER,
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function courseModule(overrides: Partial<CourseModule> & Pick<CourseModule, "id" | "title">): CourseModule {
  return {
    description: null,
    status: "published",
    createdBy: NO_USER,
    createdAt: "2026-01-01T00:00:00Z",
    updatedBy: NO_USER,
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

describe("buildCoursePreviewSections — Standard Course Preview curriculum mapping", () => {
  it("maps a module into a titled section carrying its content items", () => {
    const curriculum: Curriculum = {
      modules: [
        courseModule({
          id: "m1",
          title: "Getting Started",
          contentItems: [contentItem({ id: "c1", type: "video", title: "Welcome" }), contentItem({ id: "c2", type: "article", title: "Overview" })],
        }),
      ],
      standaloneContentItems: [],
      outlineOrder: ["m1"],
    };

    const sections = buildCoursePreviewSections(curriculum);

    expect(sections).toEqual([
      {
        id: "m1",
        title: "Getting Started",
        contentItems: [
          { id: "c1", type: "video", title: "Welcome" },
          { id: "c2", type: "article", title: "Overview" },
        ],
      },
    ]);
  });

  it("maps a standalone (module-less) lesson into a title:null single-item section", () => {
    const curriculum: Curriculum = {
      modules: [],
      standaloneContentItems: [contentItem({ id: "c1", type: "test", title: "Final Quiz" })],
      outlineOrder: ["c1"],
    };

    const sections = buildCoursePreviewSections(curriculum);

    expect(sections).toEqual([{ id: "c1", title: null, contentItems: [{ id: "c1", type: "test", title: "Final Quiz" }] }]);
  });

  it("preserves outlineOrder — a standalone lesson interleaved between two modules stays between them", () => {
    const curriculum: Curriculum = {
      modules: [
        courseModule({ id: "m1", title: "Module A", contentItems: [contentItem({ id: "c1", type: "video", title: "A1" })] }),
        courseModule({ id: "m2", title: "Module B", contentItems: [contentItem({ id: "c3", type: "video", title: "B1" })] }),
      ],
      standaloneContentItems: [contentItem({ id: "c2", type: "article", title: "Interlude" })],
      outlineOrder: ["m1", "c2", "m2"],
    };

    const sections = buildCoursePreviewSections(curriculum);

    expect(sections.map((s) => s.id)).toEqual(["m1", "c2", "m2"]);
    expect(sections[1]).toEqual({ id: "c2", title: null, contentItems: [{ id: "c2", type: "article", title: "Interlude" }] });
  });

  it("returns an empty array for a course with no curriculum yet", () => {
    const curriculum: Curriculum = { modules: [], standaloneContentItems: [], outlineOrder: [] };
    expect(buildCoursePreviewSections(curriculum)).toEqual([]);
  });

  it("a module with zero content items still renders as an empty titled section, not dropped", () => {
    const curriculum: Curriculum = {
      modules: [courseModule({ id: "m1", title: "Empty Module" })],
      standaloneContentItems: [],
      outlineOrder: ["m1"],
    };

    const sections = buildCoursePreviewSections(curriculum);

    expect(sections).toEqual([{ id: "m1", title: "Empty Module", contentItems: [] }]);
  });
});
