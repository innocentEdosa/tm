import { randomUUID, generateKeyPairSync, sign, createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyBaseLogger } from "fastify";
import { buildTestServer } from "../helpers/test-server";
import { seedTenant, seedUser, seedUserWithRole } from "../helpers/fixtures";
import { withTenantDb, getTestPool, closeTestPool } from "../helpers/pg";
import type { Db } from "../../src/db/client";
import { videoGenerationJobs } from "../../src/db/schema/video-generation";
import { tenantAiConfigs } from "../../src/db/schema/ai-usage";
import { scormPackageItems } from "../../src/db/schema/scorm";
import { __setStorageClientForTesting } from "../../src/storage/storage";
import { RecordingStorageClient } from "../unit/fixtures/recording-storage-client";
import { __setFalClientForTesting, __setJwksFetcherForTesting, type FalClient, type FalRequestRef } from "../../src/ai/video/fal-client";
import { __setAudioMeasurerForTesting, __setVideoDownloaderForTesting, runVideoWorkerTick } from "../../src/ai/video/video-worker";
import { createVideoJobs } from "../../src/ai/video/video-jobs";
import { __setAiProviderForTesting } from "../../src/ai/provider/invoke-ai";
import { NotConfiguredProvider, ScriptedProvider, usage } from "../helpers/scripted-ai-provider";

const silentLog = { error() {}, warn() {}, info() {}, debug() {} } as unknown as FastifyBaseLogger;

/** fal stand-in: every request completes on its first status check. */
class FakeFal implements FalClient {
  submitted: { endpoint: string; input: Record<string, unknown>; webhookUrl?: string }[] = [];
  failFirstClipOnce = false;
  private firstClipId: string | null = null;
  isConfigured() {
    return true;
  }
  async submit(endpoint: string, input: Record<string, unknown>, options?: { webhookUrl?: string }): Promise<FalRequestRef> {
    this.submitted.push({ endpoint, input, webhookUrl: options?.webhookUrl });
    const id = `${endpoint}#${this.submitted.length}`;
    if (endpoint.startsWith("minimax/") && !this.firstClipId) this.firstClipId = id;
    return { requestId: id, statusUrl: id, responseUrl: id };
  }
  async status() {
    return { state: "completed" as const };
  }
  async result(ref: FalRequestRef) {
    const endpoint = ref.requestId.split("#")[0];
    if (endpoint.includes("elevenlabs")) return { ok: true as const, output: { audio: { url: `https://fal.test/a/${encodeURIComponent(ref.requestId)}.mp3` } } };
    if (endpoint.includes("flux")) return { ok: true as const, output: { images: [{ url: `https://fal.test/i/${encodeURIComponent(ref.requestId)}.jpg` }] } };
    if (this.failFirstClipOnce && ref.requestId === this.firstClipId) return { ok: false as const, message: "render blocked", retryable: false };
    return { ok: true as const, output: { video: { url: `https://fal.test/v/${encodeURIComponent(ref.requestId)}.mp4` } } };
  }
}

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
  const item = (await server.inject({ method: "POST", url: `/tenant/modules/${module.id}/content-items`, headers, payload: { type: "external_import", title: "Video lesson", payload: { url: "pending", sourceType: "scorm" } } })).json().data as { id: string };
  return { tenantId, userId, headers, server, contentItemId: item.id };
}

const jobsOf = (tenantId: string) => withTenantDb(tenantId, (db: Db) => db.select().from(videoGenerationJobs));

/** Ticks the worker with a clock that jumps forward each pass, so poll delays never make a test wait. */
async function drain(tenantId: string, until: () => Promise<boolean>, max = 25) {
  for (let i = 0; i < max; i++) {
    await runVideoWorkerTick(getTestPool(), silentLog, { tenantIds: [tenantId], now: new Date(Date.now() + (i + 1) * 120_000) });
    if (await until()) return;
  }
  throw new Error("worker did not settle");
}

const longScript = "This sentence has exactly ten words in it okay. ".repeat(40);
const env = { ...process.env };

describe("video job worker (illustrated scenes)", () => {
  beforeEach(() => {
    process.env.FAL_KEY = "test-key";
    process.env.VIDEO_PROVIDER_AVATAR_POOL = "flat-vector:Rachel";
    __setAiProviderForTesting(new NotConfiguredProvider());
    delete process.env.VIDEO_MODEL;
    delete process.env.API_PUBLIC_URL;
    __setStorageClientForTesting(new RecordingStorageClient());
    __setAudioMeasurerForTesting(async () => 8);
    __setVideoDownloaderForTesting(async (_url, path) => {
      await writeFile(path, Buffer.from("fake-mp4-bytes"));
    });
  });
  afterEach(() => {
    process.env = { ...env };
    __setAudioMeasurerForTesting(null);
    __setVideoDownloaderForTesting(null);
  });
  afterAll(async () => {
    await closeTestPool();
  });

  it("renders a lesson end to end: narration per scene, an animated clip per scene, one merge, lesson imported", async () => {
    const fal = new FakeFal();
    __setFalClientForTesting(fal);
    const { tenantId, userId, server, contentItemId } = await setup();
    try {
      await withTenantDb(tenantId, (db: Db) => createVideoJobs(db, { tenantId, userId, look: { styleId: "flat-vector", voiceId: "Rachel" }, lessons: [{ contentItemId, script: longScript }] }));
      const [queued] = await jobsOf(tenantId);
      expect(queued).toMatchObject({ provider: "fal", modelId: "minimax-h3-max-turbo", avatarId: "flat-vector", voiceId: "Rachel", status: "pending" });

      await drain(tenantId, async () => (await jobsOf(tenantId))[0].status !== "pending");
      const [job] = await jobsOf(tenantId);
      expect(job.status).toBe("succeeded");
      expect(job.estimatedCostUsd).toBeGreaterThan(0);
      expect(job.leaseUntil).toBeNull();

      const renders = fal.submitted.filter((s) => s.endpoint.startsWith("minimax/"));
      const merge = fal.submitted.filter((s) => s.endpoint.includes("merge-videos"));
      expect(renders.length).toBeGreaterThan(1);
      // Every scene is drawn in the course's art style, with its own narration pinned.
      expect(renders.every((r) => String(r.input.prompt).includes("Flat vector illustration") && String(r.input.target_audio_url).length > 0)).toBe(true);
      expect(merge).toHaveLength(1);
      expect((merge[0].input.video_urls as string[]).length).toBe(renders.length);

      // The anchor lesson was imported as a real SCORM package (one package, one item: the lesson itself).
      const items = await withTenantDb(tenantId, (db: Db) => db.select().from(scormPackageItems).where(eq(scormPackageItems.contentItemId, contentItemId)));
      expect(items).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it("uses the tenant's pinned model instead of the platform default", async () => {
    __setFalClientForTesting(new FakeFal());
    const { tenantId, userId, server, contentItemId } = await setup();
    try {
      await withTenantDb(tenantId, (db: Db) => db.insert(tenantAiConfigs).values({ tenantId, videoModel: "hailuo-2.3" }));
      await withTenantDb(tenantId, (db: Db) => createVideoJobs(db, { tenantId, userId, look: { styleId: "flat-vector", voiceId: "Rachel" }, lessons: [{ contentItemId, script: longScript }] }));
      expect((await jobsOf(tenantId))[0].modelId).toBe("hailuo-2.3");
    } finally {
      await server.close();
    }
  });

  it("retry resumes the same job: scenes that rendered are not rendered or billed again", async () => {
    const fal = new FakeFal();
    fal.failFirstClipOnce = true;
    __setFalClientForTesting(fal);
    const { tenantId, userId, headers, server, contentItemId } = await setup();
    try {
      await withTenantDb(tenantId, (db: Db) => createVideoJobs(db, { tenantId, userId, look: { styleId: "flat-vector", voiceId: "Rachel" }, lessons: [{ contentItemId, script: longScript }] }));
      await drain(tenantId, async () => (await jobsOf(tenantId))[0].status === "failed");
      const [failed] = await jobsOf(tenantId);
      expect(failed.errorMessage).toContain("render blocked");

      const rendersBefore = fal.submitted.filter((s) => s.endpoint.startsWith("minimax/")).length;
      const speechBefore = fal.submitted.filter((s) => s.endpoint.includes("elevenlabs")).length;

      const retry = await server.inject({ method: "POST", url: `/tenant/ai/video-generation/jobs/${failed.id}/retry`, headers });
      expect(retry.statusCode).toBe(202);
      expect(retry.json().data.jobId).toBe(failed.id); // same job, not a new row
      expect(await jobsOf(tenantId)).toHaveLength(1);

      await drain(tenantId, async () => (await jobsOf(tenantId))[0].status === "succeeded");
      const [done] = await jobsOf(tenantId);
      expect(done.attempts).toBe(1);
      // Every scene is rendered once, plus exactly one repeat — the render that failed. Scenes that
      // had already rendered were not submitted (or billed) again, and no speech was redone.
      const segmentCount = (done.state as { scenes: unknown[] }).scenes.length;
      expect(rendersBefore).toBeLessThan(segmentCount + 1);
      expect(fal.submitted.filter((s) => s.endpoint.startsWith("minimax/")).length).toBe(segmentCount + 1);
      expect(fal.submitted.filter((s) => s.endpoint.includes("elevenlabs")).length).toBe(speechBefore);
    } finally {
      await server.close();
    }
  });

  it("two workers never advance the same job at once (leased)", async () => {
    const fal = new FakeFal();
    __setFalClientForTesting(fal);
    const { tenantId, userId, server, contentItemId } = await setup();
    try {
      await withTenantDb(tenantId, (db: Db) => createVideoJobs(db, { tenantId, userId, look: { styleId: "flat-vector", voiceId: "Rachel" }, lessons: [{ contentItemId, script: longScript }] }));
      const now = new Date(Date.now() + 120_000);
      const [a, b] = await Promise.all([
        runVideoWorkerTick(getTestPool(), silentLog, { tenantIds: [tenantId], now }),
        runVideoWorkerTick(getTestPool(), silentLog, { tenantIds: [tenantId], now }),
      ]);
      expect(a + b).toBe(1);
    } finally {
      await server.close();
    }
  });

  it("asks fal to call back when the API has a public address", async () => {
    const fal = new FakeFal();
    __setFalClientForTesting(fal);
    process.env.API_PUBLIC_URL = "https://api.example.test/";
    const { tenantId, userId, server, contentItemId } = await setup();
    try {
      await withTenantDb(tenantId, (db: Db) => createVideoJobs(db, { tenantId, userId, look: { styleId: "flat-vector", voiceId: "Rachel" }, lessons: [{ contentItemId, script: longScript }] }));
      await runVideoWorkerTick(getTestPool(), silentLog, { tenantIds: [tenantId], now: new Date(Date.now() + 120_000) });
      const [job] = await jobsOf(tenantId);
      expect(fal.submitted[0].webhookUrl).toBe(`https://api.example.test/webhooks/fal/video/${tenantId}/${job.id}`);
    } finally {
      await server.close();
    }
  });

  it("fal webhook: rejects unsigned calls and, when signed, pulls the job forward", async () => {
    __setFalClientForTesting(new FakeFal());
    const { tenantId, userId, server, contentItemId } = await setup();
    try {
      await withTenantDb(tenantId, (db: Db) => createVideoJobs(db, { tenantId, userId, look: { styleId: "flat-vector", voiceId: "Rachel" }, lessons: [{ contentItemId, script: longScript }] }));
      const [job] = await jobsOf(tenantId);
      await withTenantDb(tenantId, (db: Db) => db.update(videoGenerationJobs).set({ nextCheckAt: new Date(Date.now() + 3_600_000) }).where(eq(videoGenerationJobs.id, job.id)));

      const url = `/webhooks/fal/video/${tenantId}/${job.id}`;
      const body = JSON.stringify({ status: "OK", request_id: "r1" });
      const unsigned = await server.inject({ method: "POST", url, headers: { "content-type": "application/json" }, payload: body });
      expect(unsigned.statusCode).toBe(401);
      expect((await jobsOf(tenantId))[0].nextCheckAt.getTime()).toBeGreaterThan(Date.now() + 3_000_000);

      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      __setJwksFetcherForTesting(async () => [publicKey.export({ format: "jwk" }) as { kty: string; crv: string; x: string }]);
      const timestamp = String(Math.floor(Date.now() / 1000));
      const message = ["r1", "u1", timestamp, createHash("sha256").update(body).digest("hex")].join("\n");
      const signed = await server.inject({
        method: "POST",
        url,
        payload: body,
        headers: { "content-type": "application/json", "x-fal-webhook-request-id": "r1", "x-fal-webhook-user-id": "u1", "x-fal-webhook-timestamp": timestamp, "x-fal-webhook-signature": sign(null, Buffer.from(message), privateKey).toString("hex") },
      });
      expect(signed.statusCode).toBe(200);
      expect((await jobsOf(tenantId))[0].nextCheckAt.getTime()).toBeLessThan(Date.now() + 60_000);
    } finally {
      await server.close();
    }
  });
});


describe("video job worker (scene planning + legacy jobs)", () => {
  beforeEach(() => {
    process.env.FAL_KEY = "test-key";
    process.env.VIDEO_PROVIDER_AVATAR_POOL = "watercolor:George";
    __setStorageClientForTesting(new RecordingStorageClient());
    __setAudioMeasurerForTesting(async () => 8);
    __setVideoDownloaderForTesting(async (_url, path) => {
      await writeFile(path, Buffer.from("fake-mp4-bytes"));
    });
  });
  afterEach(() => {
    process.env = { ...env };
    __setAudioMeasurerForTesting(null);
    __setVideoDownloaderForTesting(null);
    __setAiProviderForTesting(new NotConfiguredProvider());
  });

  it("asks the AI for what each scene should show, and uses it in the clip prompts", async () => {
    const fal = new FakeFal();
    __setFalClientForTesting(fal);
    __setAiProviderForTesting(
      new ScriptedProvider([
        () => ({
          content: null,
          stopReason: "tool_use",
          usage: usage(),
          toolCalls: [{ id: "t1", name: "plan_video_scenes", arguments: { scenes: Array.from({ length: 12 }, (_, i) => ({ index: i + 1, visualPrompt: `A cheerful pharmacist explains step ${i + 1}` })) } }],
        }),
      ]),
    );
    const { tenantId, userId, server, contentItemId } = await setup();
    try {
      await withTenantDb(tenantId, (db: Db) => createVideoJobs(db, { tenantId, userId, look: { styleId: "watercolor", voiceId: "George" }, lessons: [{ contentItemId, script: longScript }] }));
      await drain(tenantId, async () => (await jobsOf(tenantId))[0].status !== "pending");
      expect((await jobsOf(tenantId))[0].status).toBe("succeeded");
      const clips = fal.submitted.filter((s) => s.endpoint.startsWith("minimax/"));
      expect(String(clips[0].input.prompt)).toContain("Soft watercolor illustration");
      expect(String(clips[0].input.prompt)).toContain("A cheerful pharmacist explains step 1");
      expect(String(clips[1].input.prompt)).toContain("A cheerful pharmacist explains step 2");
      // The narration sent for voicing is the approved script, untouched by the AI.
      const spoken = fal.submitted.filter((s) => s.endpoint.includes("elevenlabs")).map((s) => s.input.text).join(" ");
      expect(spoken.replace(/\s+/g, " ").trim()).toBe(longScript.replace(/\s+/g, " ").trim());
    } finally {
      await server.close();
    }
  });

  it("fails a leftover talking-head job with a clear message instead of rendering it", async () => {
    __setFalClientForTesting(new FakeFal());
    const { tenantId, userId, server, contentItemId } = await setup();
    try {
      await withTenantDb(tenantId, (db: Db) => createVideoJobs(db, { tenantId, userId, look: { styleId: "watercolor", voiceId: "George" }, lessons: [{ contentItemId, script: longScript }] }));
      const [job] = await jobsOf(tenantId);
      await withTenantDb(tenantId, (db: Db) => db.update(videoGenerationJobs).set({ provider: "heygen", modelId: null }).where(eq(videoGenerationJobs.id, job.id)));
      await drain(tenantId, async () => (await jobsOf(tenantId))[0].status !== "pending", 3);
      const [failed] = await jobsOf(tenantId);
      expect(failed.status).toBe("failed");
      expect(failed.errorMessage).toContain("talking-head");
    } finally {
      await server.close();
    }
  });
});
