import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildTestServer } from "../helpers/test-server";
import { seedTenant, seedUser, seedUserWithRole } from "../helpers/fixtures";
import { withTenantDb, closeTestPool, getTestPool } from "../helpers/pg";
import type { Db } from "../../src/db/client";
import type { AiProvider, ChatChunk, ChatInput, ChatResult } from "../../src/ai/provider/ai-provider";
import { __setAiProviderForTesting } from "../../src/ai/provider/invoke-ai";
import { __setFalClientForTesting, type FalClient, type FalRequestRef } from "../../src/ai/video/fal-client";
import { NotConfiguredProvider, usage } from "../helpers/scripted-ai-provider";
import { courses } from "../../src/db/schema/courses";
import { courseModules, contentItems } from "../../src/db/schema/course-content";
import { aiCourseDrafts } from "../../src/db/schema/ai-course-drafts";
import { videoGenerationJobs } from "../../src/db/schema/video-generation";
import { tenantAiConfigs } from "../../src/db/schema/ai-usage";
import { __setImageProviderForTesting } from "../../src/images/image-search-service";
import { FakeImageProvider } from "../helpers/fake-image-provider";
import { runVideoWorkerTick } from "../../src/ai/video/video-worker";
import { fileAttachments } from "../../src/db/schema/file-attachments";
import { __setStorageClientForTesting } from "../../src/storage/storage";
import { RecordingStorageClient } from "../unit/fixtures/recording-storage-client";
import { R2StorageClient } from "../../src/storage/r2-client";
import "../../src/ai/tools";

/**
 * AI-assisted course creation (`ai/course-draft/routes.ts`) — the save-and-resume workflow that
 * replaced one-shot generation: questionnaire → outline → per-lesson content → (video) script
 * approval → create. Real Postgres/RLS through `server.inject`, with a handler-based fake model
 * (lessons are generated in parallel, so a call-index script can't be used).
 */

const BODY = "<p>This lesson explains the core ideas of the topic in plain language, with a short worked example and a summary of the key takeaways for the learner.</p>";
const SCRIPT = "Welcome to this lesson. In the next few minutes you will learn the core idea, see one concrete example, and leave with a single takeaway you can use today.";

function toolResult(name: string, args: Record<string, unknown>): ChatResult {
  return { content: null, toolCalls: [{ id: randomUUID(), name, arguments: args }], stopReason: "tool_use", usage: usage() };
}

class FakeModel implements AiProvider {
  public calls: { tool: string; user: string }[] = [];
  public failLessonTitle: string | null = null;
  public truncateOutline = false;
  isConfigured() {
    return true;
  }
  async chat(input: ChatInput): Promise<ChatResult> {
    const tool = input.tools?.[0]?.name ?? "none";
    const user = input.messages.find((m) => m.role === "user")?.content ?? "";
    this.calls.push({ tool, user });
    if (tool === "propose_course_outline") {
      if (this.truncateOutline) return { content: null, toolCalls: [], stopReason: "max_tokens", usage: usage() };
      return toolResult(tool, {
        title: "Handling Customer Complaints",
        description: "A short course on de-escalation.",
        category: "Customer Service",
        learningObjectives: ["Apply the de-escalation framework"],
        requirements: [],
        modules: [
          { title: "Foundations", description: "Basics", lessons: [{ title: "Why complaints happen", description: "Root causes" }, { title: "Active listening", description: "Listening skills" }] },
          { title: "Resolution", description: "Fixing it", lessons: [{ title: "The LAST method", description: "A framework" }] },
        ],
      });
    }
    if (tool === "write_lesson") {
      if (this.failLessonTitle && user.includes(`Write lesson "${this.failLessonTitle}" now.`)) throw new Error("model exploded");
      return toolResult(tool, { articleBody: BODY });
    }
    if (tool === "write_lesson_script") return toolResult(tool, { script: SCRIPT });
    if (tool === "write_quiz") {
      return toolResult(tool, {
        questions: [
          { type: "multiple_choice", text: "What comes first?", choices: ["Listen", "Argue"], correctAnswer: "Listen", explanation: "Listening de-escalates." },
          { type: "true_false", text: "Customers are always right.", correctAnswer: "false" },
        ],
      });
    }
    throw new Error(`FakeModel: unexpected tool ${tool}`);
  }
  // eslint-disable-next-line require-yield
  async *streamChat(): AsyncIterable<ChatChunk> {
    throw new Error("not used");
  }
}

class FakeVideo implements FalClient {
  public submitted: { endpoint: string; input: Record<string, unknown> }[] = [];
  constructor(private readonly configured = true) {}
  isConfigured() {
    return this.configured;
  }
  async submit(endpoint: string, input: Record<string, unknown>): Promise<FalRequestRef> {
    this.submitted.push({ endpoint, input });
    // Rejects immediately so each job ends on its first worker pass.
    throw new Error("render rejected in test");
  }
  async status(): Promise<{ state: "completed" }> {
    return { state: "completed" };
  }
  async result(): Promise<{ ok: false; message: string; retryable: false }> {
    return { ok: false, message: "unused", retryable: false };
  }
}

const brief = (overrides: Record<string, unknown> = {}) => ({
  topic: "Handling customer complaints in a retail setting",
  audience: "Newly hired retail associates",
  objectives: "Apply the de-escalation framework to a live complaint",
  duration: "15 – 30 minutes",
  format: "Standard e-learning",
  assessments: { mode: "none", questionTypes: [], questionCount: 2 },
  aiCreativity: [],
  additionalInstructions: "",
  tone: "Friendly",
  contentDensity: "Moderate",
  ...overrides,
});

async function setup() {
  const tenantId = randomUUID();
  const userId = randomUUID();
  await seedTenant(tenantId);
  await seedUser(tenantId, userId);
  await seedUserWithRole(tenantId, userId, ["course.manage"]);
  return { tenantId, userId, headers: { "x-test-user-id": userId, "x-test-tenant-id": tenantId } };
}

async function waitFor<T>(fn: () => Promise<T | null | false>, label: string, ms = 8000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > ms) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

async function getDraft(server: FastifyInstance, headers: Record<string, string>, id: string) {
  const res = await server.inject({ method: "GET", url: `/tenant/ai/course-drafts/${id}`, headers });
  return res.json().data;
}

async function untilStatus(server: FastifyInstance, headers: Record<string, string>, id: string, status: string) {
  return waitFor(async () => {
    const draft = await getDraft(server, headers, id);
    if (draft?.status === "failed" && status !== "failed") throw new Error(`draft failed: ${draft.errorMessage}`);
    return draft?.status === status ? draft : null;
  }, `status ${status}`);
}

describe("AI-assisted course creation (drafts)", () => {
  afterEach(() => {
    __setAiProviderForTesting(new NotConfiguredProvider());
    __setFalClientForTesting(new FakeVideo(false));
    const notConfigured = new FakeImageProvider();
    notConfigured.setConfigured(false);
    __setImageProviderForTesting(notConfigured);
    delete process.env.VIDEO_PROVIDER_AVATAR_POOL;
    __setStorageClientForTesting(new R2StorageClient());
  });
  afterAll(async () => {
    await closeTestPool();
  });

  it("walks questionnaire → outline → edit → content → create, saving at every step", async () => {
    const model = new FakeModel();
    __setAiProviderForTesting(model);
    const server = await buildTestServer();
    try {
      const { tenantId, headers } = await setup();

      const created = await server.inject({ method: "POST", url: "/tenant/ai/course-drafts", headers, payload: { brief: brief({ assessments: { mode: "module", questionTypes: ["multiple_choice", "true_false"], questionCount: 2, passingScorePercent: 70, maxAttempts: 3 } }) } });
      expect(created.statusCode).toBe(202);
      const id = created.json().data.id as string;

      // Outline: generated in the background, saved on the draft, with assessments added by the server.
      const withOutline = await untilStatus(server, headers, id, "outline_ready");
      expect(withOutline.outline.title).toBe("Handling Customer Complaints");
      expect(withOutline.outline.modules).toHaveLength(2);
      expect(withOutline.outline.modules[0].lessons.map((l: { kind: string }) => l.kind)).toEqual(["content", "content", "assessment"]);
      expect(withOutline.outline.modules[0].lessons[0].key).toBeTruthy();

      // It is resumable: the draft shows up in the "continue" list.
      const listed = await server.inject({ method: "GET", url: "/tenant/ai/course-drafts", headers });
      expect(listed.json().data.map((d: { id: string }) => d.id)).toContain(id);

      // The user edits the outline: rename a lesson and add a new one. Keys are kept for existing items.
      const edited = structuredClone(withOutline.outline);
      edited.modules[0].lessons[0].title = "Why customers complain";
      edited.modules[1].lessons.splice(1, 0, { title: "Following up", description: "After the call", kind: "content" });
      const put = await server.inject({ method: "PUT", url: `/tenant/ai/course-drafts/${id}/outline`, headers, payload: edited });
      expect(put.statusCode).toBe(200);
      expect(put.json().data.outline.modules[0].lessons[0].key).toBe(withOutline.outline.modules[0].lessons[0].key);
      expect(put.json().data.outline.modules[1].lessons[1].key).toBeTruthy();

      // Not allowed before content exists.
      const early = await server.inject({ method: "POST", url: `/tenant/ai/course-drafts/${id}/create-course`, headers });
      expect(early.statusCode).toBe(409);

      const gen = await server.inject({ method: "POST", url: `/tenant/ai/course-drafts/${id}/content/generate`, headers });
      expect(gen.statusCode).toBe(202);
      const ready = await untilStatus(server, headers, id, "content_ready");
      expect(Object.values(ready.lessons as Record<string, { status: string }>).every((l) => l.status === "ready")).toBe(true);
      expect(Object.keys(ready.lessons)).toHaveLength(6); // 4 content lessons + 2 module quizzes

      // Edit one lesson by hand, then read it back.
      const firstKey = withOutline.outline.modules[0].lessons[0].key as string;
      const patch = await server.inject({ method: "PATCH", url: `/tenant/ai/course-drafts/${id}/lessons/${firstKey}`, headers, payload: { content: { kind: "article", body: "<p>Hand edited</p><script>alert(1)</script>" } } });
      expect(patch.statusCode).toBe(200);
      const read = await server.inject({ method: "GET", url: `/tenant/ai/course-drafts/${id}/lessons/${firstKey}`, headers });
      expect(read.json().data.content).toEqual({ kind: "article", body: "<p>Hand edited</p>" });

      // Create the real course.
      const made = await server.inject({ method: "POST", url: `/tenant/ai/course-drafts/${id}/create-course`, headers });
      expect(made.statusCode).toBe(201);
      const courseId = made.json().data.courseId as string;

      const [course] = await withTenantDb(tenantId, (db: Db) => db.select().from(courses).where(eq(courses.id, courseId)));
      expect(course.title).toBe("Handling Customer Complaints");
      expect(course.status).toBe("draft");
      expect(course.durationValue).toBe(25);
      const modules = await withTenantDb(tenantId, (db: Db) => db.select().from(courseModules).where(eq(courseModules.courseId, courseId)));
      expect(modules).toHaveLength(2);
      const items = await withTenantDb(tenantId, (db: Db) => db.select().from(contentItems).where(eq(contentItems.courseId, courseId)));
      expect(items).toHaveLength(6);
      const quiz = items.find((i) => i.type === "test" && i.title.startsWith("Knowledge check: Foundations"))!;
      expect((quiz.payload as { questions: unknown[]; settings: unknown }).questions).toHaveLength(2);
      expect((quiz.payload as { settings: unknown }).settings).toEqual({ passingScorePercent: 70, maxAttempts: 3 });
      // Lessons keep the order the user arranged, quizzes last in their module.
      const foundations = modules.find((m) => m.title === "Foundations")!;
      const ordered = items.filter((i) => i.moduleId === foundations.id).sort((a, b) => a.position - b.position).map((i) => i.title);
      expect(ordered).toEqual(["Why customers complain", "Active listening", "Knowledge check: Foundations"]);
      const edited1 = items.find((i) => i.title === "Why customers complain")!;
      expect((edited1.payload as { body: string }).body).toBe("<p>Hand edited</p>");

      // The draft is closed out, and a second create returns the same course instead of a duplicate.
      const again = await server.inject({ method: "POST", url: `/tenant/ai/course-drafts/${id}/create-course`, headers });
      expect(again.statusCode).toBe(200);
      expect(again.json().data.courseId).toBe(courseId);
      const allCourses = await withTenantDb(tenantId, (db: Db) => db.select().from(courses));
      expect(allCourses).toHaveLength(1);
      const stillListed = await server.inject({ method: "GET", url: "/tenant/ai/course-drafts", headers });
      expect(stillListed.json().data).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it("keeps a failed lesson isolated, lets the user retry it, and blocks creation until it's written", async () => {
    const model = new FakeModel();
    model.failLessonTitle = "Active listening";
    __setAiProviderForTesting(model);
    const server = await buildTestServer();
    try {
      const { headers } = await setup();
      const id = (await server.inject({ method: "POST", url: "/tenant/ai/course-drafts", headers, payload: { brief: brief() } })).json().data.id as string;
      const outlineDraft = await untilStatus(server, headers, id, "outline_ready");
      await server.inject({ method: "POST", url: `/tenant/ai/course-drafts/${id}/content/generate`, headers });
      const ready = await untilStatus(server, headers, id, "content_ready");

      const failedKey = outlineDraft.outline.modules[0].lessons[1].key as string;
      expect(ready.lessons[failedKey].status).toBe("failed");
      expect(ready.lessons[failedKey].errorMessage).toBeTruthy();
      expect(ready.lessons[outlineDraft.outline.modules[0].lessons[0].key].status).toBe("ready");

      const blocked = await server.inject({ method: "POST", url: `/tenant/ai/course-drafts/${id}/create-course`, headers });
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json().message).toContain("Active listening");

      // Retry with a note; the note reaches the model.
      model.failLessonTitle = null;
      const retry = await server.inject({ method: "POST", url: `/tenant/ai/course-drafts/${id}/lessons/${failedKey}/regenerate`, headers, payload: { note: "make it shorter" } });
      expect(retry.statusCode).toBe(202);
      await waitFor(async () => (await getDraft(server, headers, id)).lessons[failedKey].status === "ready", "lesson retry");
      expect(model.calls.some((c) => c.user.includes("Requested change") || c.user.includes("make it shorter"))).toBe(true);

      const made = await server.inject({ method: "POST", url: `/tenant/ai/course-drafts/${id}/create-course`, headers });
      expect(made.statusCode).toBe(201);
    } finally {
      await server.close();
    }
  });

  it("reports a truncated model response as such, and the outline can be retried", async () => {
    const model = new FakeModel();
    model.truncateOutline = true;
    __setAiProviderForTesting(model);
    const server = await buildTestServer();
    try {
      const { headers } = await setup();
      const id = (await server.inject({ method: "POST", url: "/tenant/ai/course-drafts", headers, payload: { brief: brief() } })).json().data.id as string;
      const failed = await untilStatus(server, headers, id, "failed");
      expect(failed.failedStage).toBe("outline");
      expect(failed.errorMessage).toContain("ran out of room");

      model.truncateOutline = false;
      const retry = await server.inject({ method: "POST", url: `/tenant/ai/course-drafts/${id}/outline/regenerate`, headers, payload: { note: "keep it brief" } });
      expect(retry.statusCode).toBe(202);
      await untilStatus(server, headers, id, "outline_ready");
    } finally {
      await server.close();
    }
  });

  it("requires every video script to be approved before any video is made", async () => {
    process.env.VIDEO_PROVIDER_AVATAR_POOL = "flat-vector:Rachel";
    const video = new FakeVideo();
    __setFalClientForTesting(video);
    const model = new FakeModel();
    __setAiProviderForTesting(model);
    const server = await buildTestServer();
    try {
      const { tenantId, headers } = await setup();
      const id = (await server.inject({ method: "POST", url: "/tenant/ai/course-drafts", headers, payload: { brief: brief({ format: "Video-based course" }) } })).json().data.id as string;
      const outlineDraft = await untilStatus(server, headers, id, "outline_ready");
      await server.inject({ method: "POST", url: `/tenant/ai/course-drafts/${id}/content/generate`, headers });
      await untilStatus(server, headers, id, "content_ready");

      // The model was asked for narration, not an article.
      expect(model.calls.some((c) => c.tool === "write_lesson_script")).toBe(true);
      expect(model.calls.some((c) => c.tool === "write_lesson")).toBe(false);

      const blocked = await server.inject({ method: "POST", url: `/tenant/ai/course-drafts/${id}/create-course`, headers });
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json().message).toContain("approved");
      expect(video.submitted).toHaveLength(0);

      // Approve one by one; editing a script withdraws its approval.
      const keys: string[] = outlineDraft.outline.modules.flatMap((m: { lessons: { key: string }[] }) => m.lessons.map((l) => l.key));
      for (const key of keys) {
        const ok = await server.inject({ method: "POST", url: `/tenant/ai/course-drafts/${id}/lessons/${key}/approve`, headers, payload: { approved: true } });
        expect(ok.statusCode).toBe(200);
      }
      await server.inject({ method: "PATCH", url: `/tenant/ai/course-drafts/${id}/lessons/${keys[0]}`, headers, payload: { content: { kind: "video", script: "<p>A new **script** for [pause] this lesson.</p>" } } });
      expect((await getDraft(server, headers, id)).lessons[keys[0]].scriptApproved).toBe(false);
      expect((await server.inject({ method: "POST", url: `/tenant/ai/course-drafts/${id}/create-course`, headers })).statusCode).toBe(409);

      await server.inject({ method: "POST", url: `/tenant/ai/course-drafts/${id}/lessons/approve-all`, headers });

      // The cost estimate (provider spend + planning tokens) is available before anything is created…
      const est = await server.inject({ method: "GET", url: `/tenant/ai/course-drafts/${id}/video-estimate`, headers });
      expect(est.statusCode).toBe(200);
      const estimate = est.json().data;
      expect(estimate.lessonsCounted).toBe(3);
      expect(estimate.estimate.model.id).toBe("minimax-h3-max-turbo");
      expect(estimate.estimate.scenes).toBeGreaterThanOrEqual(3);
      expect(estimate.estimate.totalUsd).toBeGreaterThan(0);
      expect(estimate.estimate.planning.totalTokens).toBeGreaterThan(0);
      expect(estimate.budget.budgetUsd).toBeNull();
      expect(estimate.wouldExceed).toBe(false);

      // …and a monthly budget that can't cover it blocks creation before a course is made.
      const setBudget = (usd: number | null) =>
        withTenantDb(tenantId, (db: Db) => db.insert(tenantAiConfigs).values({ tenantId, videoBudgetUsd: usd }).onConflictDoUpdate({ target: tenantAiConfigs.tenantId, set: { videoBudgetUsd: usd } }));
      await setBudget(0.01);
      expect((await server.inject({ method: "GET", url: `/tenant/ai/course-drafts/${id}/video-estimate`, headers })).json().data.wouldExceed).toBe(true);
      const blockedByBudget = await server.inject({ method: "POST", url: `/tenant/ai/course-drafts/${id}/create-course`, headers });
      expect(blockedByBudget.statusCode).toBe(422);
      expect(blockedByBudget.json().message).toContain("video budget");
      expect((await getDraft(server, headers, id)).status).toBe("content_ready");
      expect(await withTenantDb(tenantId, (db: Db) => db.select().from(videoGenerationJobs))).toHaveLength(0);
      await setBudget(null);

      const made = await server.inject({ method: "POST", url: `/tenant/ai/course-drafts/${id}/create-course`, headers });
      expect(made.statusCode).toBe(201);
      expect(made.json().data.videoLessons).toBe(3);

      const jobs = await withTenantDb(tenantId, (db: Db) => db.select().from(videoGenerationJobs));
      expect(jobs).toHaveLength(3);
      expect(new Set(jobs.map((j) => j.avatarId))).toEqual(new Set(["flat-vector"]));
      // The edited script was cleaned of markup before it could ever be spoken.
      expect(jobs.some((j) => j.script === "A new script for this lesson.")).toBe(true);
      // Jobs are only queued by the request; the video worker renders them. FakeVideo rejects every
      // submit, and a step gives up after three rejected submits, so a few passes leave all three failed.
      expect(jobs.every((j) => j.provider === "fal" && j.status === "pending")).toBe(true);
      for (let pass = 1; pass <= 4; pass++) {
        await runVideoWorkerTick(getTestPool(), { error() {}, warn() {}, info() {}, debug() {} } as never, { tenantIds: [tenantId], now: new Date(Date.now() + pass * 120_000) });
      }
      expect((await withTenantDb(tenantId, (db: Db) => db.select().from(videoGenerationJobs).where(eq(videoGenerationJobs.status, "failed")))).length).toBe(3);
    } finally {
      await server.close();
    }
  });

  it("rejects video mode when no video provider is configured, bad briefs, and bad outline edits", async () => {
    __setAiProviderForTesting(new FakeModel());
    const server = await buildTestServer();
    try {
      const { headers } = await setup();
      const noVideo = await server.inject({ method: "POST", url: "/tenant/ai/course-drafts", headers, payload: { brief: brief({ format: "Video-based course" }) } });
      expect([422, 503]).toContain(noVideo.statusCode);

      const badBrief = await server.inject({ method: "POST", url: "/tenant/ai/course-drafts", headers, payload: { brief: brief({ topic: "" }) } });
      expect(badBrief.statusCode).toBe(400);

      const id = (await server.inject({ method: "POST", url: "/tenant/ai/course-drafts", headers, payload: { brief: brief() } })).json().data.id as string;
      const draft = await untilStatus(server, headers, id, "outline_ready");
      const dup = structuredClone(draft.outline);
      dup.modules[1].title = dup.modules[0].title;
      expect((await server.inject({ method: "PUT", url: `/tenant/ai/course-drafts/${id}/outline`, headers, payload: dup })).statusCode).toBe(400);
      const empty = structuredClone(draft.outline);
      empty.modules[0].lessons = [];
      expect((await server.inject({ method: "PUT", url: `/tenant/ai/course-drafts/${id}/outline`, headers, payload: empty })).statusCode).toBe(400);
    } finally {
      await server.close();
    }
  });

  it("fails a draft whose background job was lost to a restart, instead of spinning forever", async () => {
    __setAiProviderForTesting(new FakeModel());
    const server = await buildTestServer();
    try {
      const { tenantId, userId, headers } = await setup();
      const [row] = await withTenantDb(tenantId, (db: Db) =>
        db
          .insert(aiCourseDrafts)
          .values({ tenantId, userId, title: "Orphaned", status: "outline_generating", brief: brief(), updatedAt: new Date(Date.now() - 60 * 60 * 1000) })
          .returning({ id: aiCourseDrafts.id }),
      );
      const draft = await getDraft(server, headers, row.id);
      expect(draft.status).toBe("failed");
      expect(draft.failedStage).toBe("outline");
    } finally {
      await server.close();
    }
  });

  it("never exposes one user's draft to another, in the same tenant or another", async () => {
    __setAiProviderForTesting(new FakeModel());
    const server = await buildTestServer();
    try {
      const a = await setup();
      const b = await setup();
      const id = (await server.inject({ method: "POST", url: "/tenant/ai/course-drafts", headers: a.headers, payload: { brief: brief() } })).json().data.id as string;
      await untilStatus(server, a.headers, id, "outline_ready");

      expect((await server.inject({ method: "GET", url: `/tenant/ai/course-drafts/${id}`, headers: b.headers })).statusCode).toBe(404);
      expect((await server.inject({ method: "DELETE", url: `/tenant/ai/course-drafts/${id}`, headers: b.headers })).statusCode).toBe(404);

      const colleagueId = randomUUID();
      await seedUser(a.tenantId, colleagueId);
      await seedUserWithRole(a.tenantId, colleagueId, ["course.manage"]);
      const colleague = { "x-test-user-id": colleagueId, "x-test-tenant-id": a.tenantId };
      expect((await server.inject({ method: "GET", url: `/tenant/ai/course-drafts/${id}`, headers: colleague })).statusCode).toBe(404);

      const noPermission = randomUUID();
      await seedUser(a.tenantId, noPermission);
      expect((await server.inject({ method: "GET", url: "/tenant/ai/course-drafts", headers: { "x-test-user-id": noPermission, "x-test-tenant-id": a.tenantId } })).statusCode).toBe(403);

      expect((await server.inject({ method: "DELETE", url: `/tenant/ai/course-drafts/${id}`, headers: a.headers })).statusCode).toBe(200);
      expect((await server.inject({ method: "GET", url: `/tenant/ai/course-drafts/${id}`, headers: a.headers })).statusCode).toBe(404);
    } finally {
      await server.close();
    }
  });

  /** A draft at `outline_ready`, written by the fake model. */
  async function outlineReadyDraft(server: FastifyInstance, headers: Record<string, string>) {
    const id = (await server.inject({ method: "POST", url: "/tenant/ai/course-drafts", headers, payload: { brief: brief() } })).json().data.id as string;
    const draft = await untilStatus(server, headers, id, "outline_ready");
    return { id, draft };
  }

  async function writeAndCreate(server: FastifyInstance, headers: Record<string, string>, id: string) {
    await server.inject({ method: "POST", url: `/tenant/ai/course-drafts/${id}/content/generate`, headers });
    await untilStatus(server, headers, id, "content_ready");
    return server.inject({ method: "POST", url: `/tenant/ai/course-drafts/${id}/create-course`, headers });
  }

  it("carries the Overview tab's course information (sub-category, delivery mode, duration, rich description) onto the course", async () => {
    __setAiProviderForTesting(new FakeModel());
    const server = await buildTestServer();
    try {
      const { tenantId, headers } = await setup();
      const { id, draft } = await outlineReadyDraft(server, headers);

      // The AI's own defaults, before the user touches anything: self-paced, sized from the questionnaire.
      expect(draft.outline.deliveryMode).toBe("self_paced");
      expect(draft.outline.duration).toEqual({ value: 25, unit: "minutes" });
      expect(draft.outline.subcategory).toBe("");

      const edited = structuredClone(draft.outline);
      edited.subcategory = "Customer care";
      edited.deliveryMode = "blended";
      edited.duration = { value: 2, unit: "hours" };
      edited.description = "<p>A <strong>rich</strong> description.</p>";
      const put = await server.inject({ method: "PUT", url: `/tenant/ai/course-drafts/${id}/outline`, headers, payload: edited });
      expect(put.statusCode).toBe(200);
      expect(put.json().data.outline.deliveryMode).toBe("blended");

      const bad = structuredClone(edited);
      bad.deliveryMode = "carrier-pigeon";
      expect((await server.inject({ method: "PUT", url: `/tenant/ai/course-drafts/${id}/outline`, headers, payload: bad })).statusCode).toBe(400);

      const made = await writeAndCreate(server, headers, id);
      expect(made.statusCode).toBe(201);
      const [course] = await withTenantDb(tenantId, (db: Db) => db.select().from(courses).where(eq(courses.id, made.json().data.courseId)));
      expect(course.subcategory).toBe("Customer care");
      expect(course.deliveryMode).toBe("blended");
      expect(Number(course.durationValue)).toBe(2);
      expect(course.durationUnit).toBe("hours");
      expect(course.description).toBe("<p>A <strong>rich</strong> description.</p>");
    } finally {
      await server.close();
    }
  });

  it("treats blank objective and requirement rows as nothing, not as an error", async () => {
    __setAiProviderForTesting(new FakeModel());
    const server = await buildTestServer();
    try {
      const { headers } = await setup();
      const { id, draft } = await outlineReadyDraft(server, headers);
      const edited = structuredClone(draft.outline);
      edited.learningObjectives = ["Do the thing", "", "   "];
      edited.requirements = ["", "A laptop"];
      const put = await server.inject({ method: "PUT", url: `/tenant/ai/course-drafts/${id}/outline`, headers, payload: edited });
      expect(put.statusCode).toBe(200);
      expect(put.json().data.outline.learningObjectives).toEqual(["Do the thing"]);
      expect(put.json().data.outline.requirements).toEqual(["A laptop"]);

      // Both lists may be empty entirely.
      edited.learningObjectives = [];
      edited.requirements = [];
      expect((await server.inject({ method: "PUT", url: `/tenant/ai/course-drafts/${id}/outline`, headers, payload: edited })).statusCode).toBe(200);
    } finally {
      await server.close();
    }
  });

  it("uploads a cover image to the draft and makes it the course's image on create", async () => {
    __setAiProviderForTesting(new FakeModel());
    const storage = new RecordingStorageClient();
    __setStorageClientForTesting(storage);
    const server = await buildTestServer();
    try {
      const { tenantId, headers } = await setup();
      const { id } = await outlineReadyDraft(server, headers);

      const wrongType = await server.inject({ method: "POST", url: `/tenant/ai/course-drafts/${id}/cover/upload-url`, headers, payload: { fileName: "x.pdf", contentType: "application/pdf", sizeBytes: 1000 } });
      expect(wrongType.statusCode).toBe(422);

      const slot = await server.inject({ method: "POST", url: `/tenant/ai/course-drafts/${id}/cover/upload-url`, headers, payload: { fileName: "cover.png", contentType: "image/png", sizeBytes: 2048 } });
      expect(slot.statusCode).toBe(201);
      const key = slot.json().data.storageKey as string;
      expect(key).toContain(`ai-course-drafts/${id}/cover/`);

      // Can't claim an arbitrary object, nor one that never finished uploading.
      const foreign = await server.inject({ method: "PUT", url: `/tenant/ai/course-drafts/${id}/cover`, headers, payload: { storageKey: "someone/elses/file.png", fileName: "f.png", contentType: "image/png", sizeBytes: 10 } });
      expect(foreign.statusCode).toBe(400);
      const notUploaded = await server.inject({ method: "PUT", url: `/tenant/ai/course-drafts/${id}/cover`, headers, payload: { storageKey: key, fileName: "cover.png", contentType: "image/png", sizeBytes: 2048 } });
      expect(notUploaded.statusCode).toBe(422);

      storage.simulateUpload(key, 2048);
      const ok = await server.inject({ method: "PUT", url: `/tenant/ai/course-drafts/${id}/cover`, headers, payload: { storageKey: key, fileName: "cover.png", contentType: "image/png", sizeBytes: 2048 } });
      expect(ok.statusCode).toBe(200);
      const shown = await getDraft(server, headers, id);
      expect(shown.cover).toEqual({ fileName: "cover.png" });
      expect(shown.coverUrl).toContain("recording-storage.test/download");

      // Replacing it removes the superseded scratch upload.
      const second = (await server.inject({ method: "POST", url: `/tenant/ai/course-drafts/${id}/cover/upload-url`, headers, payload: { fileName: "two.png", contentType: "image/png", sizeBytes: 100 } })).json().data.storageKey as string;
      storage.simulateUpload(second, 100);
      await server.inject({ method: "PUT", url: `/tenant/ai/course-drafts/${id}/cover`, headers, payload: { storageKey: second, fileName: "two.png", contentType: "image/png", sizeBytes: 100 } });
      expect(storage.deletedKeys).toContain(key);

      const made = await writeAndCreate(server, headers, id);
      expect(made.statusCode).toBe(201);
      const attachments = await withTenantDb(tenantId, (db: Db) => db.select().from(fileAttachments).where(eq(fileAttachments.entityId, made.json().data.courseId)));
      expect(attachments).toHaveLength(1);
      expect(attachments[0]).toMatchObject({ entityType: "course", kind: "file", status: "ready", storageKey: second, fileName: "two.png" });
    } finally {
      await server.close();
    }
  });

  it("picks a cover from the file library without ever deleting the library's file", async () => {
    __setAiProviderForTesting(new FakeModel());
    const storage = new RecordingStorageClient();
    __setStorageClientForTesting(storage);
    const server = await buildTestServer();
    try {
      const mine = await setup();
      const other = await setup();
      const library = async (tenantId: string, userId: string, overrides: Record<string, unknown> = {}) => {
        const [row] = await withTenantDb(tenantId, (db: Db) =>
          db
            .insert(fileAttachments)
            .values({ tenantId, entityType: "course", entityId: randomUUID(), kind: "file", fileName: "library.png", contentType: "image/png", sizeBytes: 5000, storageKey: `${tenantId}/library/${randomUUID()}.png`, status: "ready", createdByUserId: userId, ...overrides })
            .returning(),
        );
        return row;
      };
      const file = await library(mine.tenantId, mine.userId);
      const pdf = await library(mine.tenantId, mine.userId, { contentType: "application/pdf", fileName: "doc.pdf" });
      const foreign = await library(other.tenantId, other.userId);

      const { id } = await outlineReadyDraft(server, mine.headers);
      const reuse = (sourceAttachmentId: string) => server.inject({ method: "POST", url: `/tenant/ai/course-drafts/${id}/cover/reuse`, headers: mine.headers, payload: { sourceAttachmentId } });
      expect((await reuse(foreign.id)).statusCode).toBe(404); // another tenant's file
      expect((await reuse(pdf.id)).statusCode).toBe(422); // not an image
      expect((await reuse(file.id)).statusCode).toBe(200);

      // Removing/replacing a library cover must not delete the library's own object.
      expect((await server.inject({ method: "DELETE", url: `/tenant/ai/course-drafts/${id}/cover`, headers: mine.headers })).statusCode).toBe(200);
      expect((await getDraft(server, mine.headers, id)).cover).toBeNull();
      expect(storage.deletedKeys).not.toContain(file.storageKey);

      await reuse(file.id);
      storage.simulateUpload(file.storageKey!, 5000);
      const made = await writeAndCreate(server, mine.headers, id);
      expect(made.statusCode).toBe(201);
      const attachments = await withTenantDb(mine.tenantId, (db: Db) => db.select().from(fileAttachments).where(eq(fileAttachments.entityId, made.json().data.courseId)));
      expect(attachments).toHaveLength(1);
      expect(attachments[0].storageKey).toBe(file.storageKey);
      expect(storage.deletedKeys).not.toContain(file.storageKey);
    } finally {
      await server.close();
    }
  });

  it("deletes a discarded draft's scratch cover, but not a course's image", async () => {
    __setAiProviderForTesting(new FakeModel());
    const storage = new RecordingStorageClient();
    __setStorageClientForTesting(storage);
    const server = await buildTestServer();
    try {
      const { headers } = await setup();
      const { id } = await outlineReadyDraft(server, headers);
      const key = (await server.inject({ method: "POST", url: `/tenant/ai/course-drafts/${id}/cover/upload-url`, headers, payload: { fileName: "c.png", contentType: "image/png", sizeBytes: 50 } })).json().data.storageKey as string;
      storage.simulateUpload(key, 50);
      await server.inject({ method: "PUT", url: `/tenant/ai/course-drafts/${id}/cover`, headers, payload: { storageKey: key, fileName: "c.png", contentType: "image/png", sizeBytes: 50 } });

      expect((await server.inject({ method: "DELETE", url: `/tenant/ai/course-drafts/${id}`, headers })).statusCode).toBe(200);
      expect(storage.deletedKeys).toContain(key);
    } finally {
      await server.close();
    }
  });
});
