import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildTestServer } from "../helpers/test-server";
import { seedTenant, seedUser, seedUserWithRole } from "../helpers/fixtures";
import { withTenantDb, closeTestPool } from "../helpers/pg";
import type { Db } from "../../src/db/client";
import { tenantAiConfigs } from "../../src/db/schema/ai-usage";
import { videoGenerationJobs } from "../../src/db/schema/video-generation";
import { createVideoJobs } from "../../src/ai/video/video-jobs";
import { estimateVideoCost } from "../../src/ai/video/video-estimate";
import { VideoBudgetExceededError, getVideoBudgetStatus } from "../../src/ai/video/video-budget";
import { getFalVideoModel } from "../../src/ai/video/fal-models";
import { splitScriptIntoSegments } from "../../src/ai/video/script-segments";

const env = { ...process.env };
const script = "This sentence has exactly ten words in it okay. ".repeat(40); // ~400 words ≈ 2.5 min of narration
const look = { styleId: "flat-vector", voiceId: "Rachel" };

async function setup() {
  const tenantId = randomUUID();
  await seedTenant(tenantId);
  const userId = randomUUID();
  await seedUser(tenantId, userId);
  await seedUserWithRole(tenantId, userId, ["course.manage"]);
  const server = await buildTestServer();
  const headers = { "x-test-user-id": userId, "x-test-tenant-id": tenantId };
  const course = (await server.inject({ method: "POST", url: "/tenant/courses", headers, payload: { title: `C ${randomUUID()}`, category: "Technical", deliveryMode: "virtual", duration: { value: 1, unit: "hours" } } })).json().data as { id: string };
  const module = (await server.inject({ method: "POST", url: `/tenant/courses/${course.id}/modules`, headers, payload: { title: "M" } })).json().data as { id: string };
  const items: string[] = [];
  for (let i = 0; i < 3; i++) {
    const item = (await server.inject({ method: "POST", url: `/tenant/modules/${module.id}/content-items`, headers, payload: { type: "external_import", title: `Video ${i}`, payload: { url: "pending", sourceType: "scorm" } } })).json().data as { id: string };
    items.push(item.id);
  }
  return { tenantId, userId, server, items };
}

const setBudget = (tenantId: string, videoBudgetUsd: number | null) =>
  withTenantDb(tenantId, (db: Db) => db.insert(tenantAiConfigs).values({ tenantId, videoBudgetUsd }).onConflictDoUpdate({ target: tenantAiConfigs.tenantId, set: { videoBudgetUsd } }));

describe("video cost estimate + monthly budget", () => {
  beforeEach(() => {
    process.env.FAL_KEY = "test-key";
    process.env.VIDEO_PROVIDER_AVATAR_POOL = "flat-vector:Rachel";
  });
  afterEach(() => {
    process.env = { ...env };
  });
  afterAll(async () => {
    await closeTestPool();
  });

  it("itemizes the estimate from the real scene split and per-model pricing, with planning tokens", async () => {
    const { tenantId, server } = await setup();
    try {
      const h3 = getFalVideoModel("minimax-h3-max-turbo")!;
      const hailuo = getFalVideoModel("hailuo-2.3")!;
      const h3Low = getFalVideoModel("minimax-h3-max-turbo-480p")!;
      const a = await withTenantDb(tenantId, (db: Db) => estimateVideoCost(db, { scripts: [script, script], model: h3 }));
      const scenesPerLesson = splitScriptIntoSegments(script, h3.maxSegmentSeconds * 0.8).length;
      expect(a.lessons).toBe(2);
      expect(a.scenes).toBe(scenesPerLesson * 2);
      expect(a.narrationSeconds).toBeGreaterThan(100);
      expect(a.breakdown.stillsUsd).toBe(0); // text-to-video: no separate illustration step
      expect(a.breakdown.clipsUsd).toBeGreaterThan(a.breakdown.voiceUsd * 10); // clips dominate; voice is small
      expect(a.videoUsd).toBeCloseTo(Object.values(a.breakdown).reduce((x, y) => x + y, 0), 3);
      expect(a.planning.totalTokens).toBe(a.planning.inputTokens + a.planning.outputTokens);
      expect(a.planning.inputTokens).toBeGreaterThan(0);
      expect(a.planning.costUsd).toBeNull(); // no model price configured → unknown, never $0
      expect(a.totalUsd).toBe(a.videoUsd);

      const b = await withTenantDb(tenantId, (db: Db) => estimateVideoCost(db, { scripts: [script], model: hailuo }));
      expect(b.breakdown.stillsUsd).toBeGreaterThan(0);
      expect(b.breakdown.narrationMixUsd).toBeGreaterThan(0);
      // Hailuo costs more per second than H3, and the estimate says so.
      const h3One = await withTenantDb(tenantId, (db: Db) => estimateVideoCost(db, { scripts: [script], model: h3 }));
      expect(b.breakdown.clipsUsd).toBeGreaterThan(h3One.breakdown.clipsUsd);
      // The 480p variant is the cheapest option and the estimate says so.
      const low = await withTenantDb(tenantId, (db: Db) => estimateVideoCost(db, { scripts: [script], model: h3Low }));
      expect(low.breakdown.clipsUsd).toBeLessThan(h3One.breakdown.clipsUsd * 0.7);

      expect((await withTenantDb(tenantId, (db: Db) => estimateVideoCost(db, { scripts: ["<p> </p>"], model: h3 }))).totalUsd).toBe(0);
    } finally {
      await server.close();
    }
  });

  it("with no budget set, queues jobs and records each job's projected cost", async () => {
    const { tenantId, userId, server, items } = await setup();
    try {
      await withTenantDb(tenantId, (db: Db) => createVideoJobs(db, { tenantId, userId, look, lessons: [{ contentItemId: items[0], script }] }));
      const [job] = await withTenantDb(tenantId, (db: Db) => db.select().from(videoGenerationJobs));
      expect(job.estimatedTotalUsd).toBeGreaterThan(0);
      const status = await withTenantDb(tenantId, (db: Db) => getVideoBudgetStatus(db, tenantId));
      expect(status).toMatchObject({ budgetUsd: null, remainingUsd: null });
      expect(status.committedUsd).toBeCloseTo(job.estimatedTotalUsd, 4); // in-flight jobs count at their projection
    } finally {
      await server.close();
    }
  });

  it("refuses to queue anything when the estimate is over the monthly budget, and writes no jobs", async () => {
    const { tenantId, userId, server, items } = await setup();
    try {
      await setBudget(tenantId, 1);
      await expect(withTenantDb(tenantId, (db: Db) => createVideoJobs(db, { tenantId, userId, look, lessons: [{ contentItemId: items[0], script }] }))).rejects.toBeInstanceOf(VideoBudgetExceededError);
      expect(await withTenantDb(tenantId, (db: Db) => db.select().from(videoGenerationJobs))).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it("counts jobs already in flight, so queuing lessons in separate batches can't slip past the cap", async () => {
    const { tenantId, userId, server, items } = await setup();
    try {
      const one = await withTenantDb(tenantId, (db: Db) => estimateVideoCost(db, { scripts: [script], model: getFalVideoModel("minimax-h3-max-turbo")! }));
      await setBudget(tenantId, Math.round((one.videoUsd * 1.5) * 100) / 100); // room for one lesson, not two
      await withTenantDb(tenantId, (db: Db) => createVideoJobs(db, { tenantId, userId, look, lessons: [{ contentItemId: items[0], script }] }));
      await expect(withTenantDb(tenantId, (db: Db) => createVideoJobs(db, { tenantId, userId, look, lessons: [{ contentItemId: items[1], script }] }))).rejects.toThrow(/video budget/);
      expect(await withTenantDb(tenantId, (db: Db) => db.select().from(videoGenerationJobs))).toHaveLength(1);

      // Raising the budget lets the next one through.
      await setBudget(tenantId, 1000);
      await withTenantDb(tenantId, (db: Db) => createVideoJobs(db, { tenantId, userId, look, lessons: [{ contentItemId: items[1], script }] }));
      expect(await withTenantDb(tenantId, (db: Db) => db.select().from(videoGenerationJobs))).toHaveLength(2);
      const status = await withTenantDb(tenantId, (db: Db) => getVideoBudgetStatus(db, tenantId));
      expect(status.remainingUsd).toBeCloseTo(1000 - status.committedUsd, 4);
      void eq;
    } finally {
      await server.close();
    }
  });
});
