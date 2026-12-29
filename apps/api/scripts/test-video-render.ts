/**
 * One-off: renders ONE short illustrated video lesson for a tenant against the real fal.ai API, using the
 * real worker. Costs real money (a ~15 s script ≈ $0.5–1 at the default model).
 *
 *   pnpm exec tsx --env-file=.env scripts/test-video-render.ts <tenantSubdomain>
 *
 * It creates a course "Video pipeline test <time>" with one lesson in that tenant, queues the job, then
 * ticks the worker until the job settles. Uses the same dev-only auth stub as the test suite.
 */
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { buildServer } from "../src/server";
import { createVideoJobs } from "../src/ai/video/video-jobs";
import { runVideoWorkerTick } from "../src/ai/video/video-worker";
import { pickRandomVideoLook, resolveVideoModel } from "../src/ai/video/video-settings";
import type { Db } from "../src/db/client";

const SCRIPT =
  "Washing your hands properly takes only twenty seconds. First, wet your hands and lather them with soap. " +
  "Then scrub every part, including your thumbs and under your nails, before rinsing and drying with a clean towel.";

async function main() {
  const subdomain = process.argv[2];
  if (!subdomain) throw new Error("usage: test-video-render.ts <tenantSubdomain>");
  if (!process.env.FAL_KEY) throw new Error("FAL_KEY is not set in .env");

  const owner = new Pool({ connectionString: process.env.DATABASE_URL });
  const tenant = (await owner.query("select id, name from tenants where subdomain = $1", [subdomain])).rows[0];
  if (!tenant) throw new Error(`no tenant with subdomain ${subdomain}`);
  const user = (
    await owner.query(
      "select u.id from users u join user_roles ur on ur.user_id = u.id join roles r on r.id = ur.role_id where u.tenant_id = $1 order by (r.name ilike '%admin%') desc limit 1",
      [tenant.id],
    )
  ).rows[0];
  if (!user) throw new Error("tenant has no users");
  await owner.end();

  const server = await buildServer({
    registerAuthStub(s) {
      s.addHook("onRequest", async (request) => {
        const userId = request.headers["x-test-user-id"];
        const tenantId = request.headers["x-test-tenant-id"];
        if (typeof userId === "string" && typeof tenantId === "string") request.user = { id: userId, tenantId };
      });
    },
  });
  const headers = { "x-test-user-id": user.id as string, "x-test-tenant-id": tenant.id as string };
  const pool = (server as unknown as { pg: { pool: Pool } }).pg.pool;
  const withDb = async <T>(fn: (db: Db) => Promise<T>): Promise<T> => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("select set_config('app.tenant_id', $1, true)", [tenant.id]);
      const out = await fn(drizzle(client) as unknown as Db);
      await client.query("COMMIT");
      return out;
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  };

  try {
    const resumeJobId = process.argv[3];
    let jobId = resumeJobId;
    let course: { id: string } = { id: "(resumed)" };
    let item: { id: string } = { id: "(resumed)" };
    if (!resumeJobId) {
    course = (await server.inject({ method: "POST", url: "/tenant/courses", headers, payload: { title: `Video pipeline test ${new Date().toISOString().slice(0, 16)}`, category: "Technical", deliveryMode: "virtual", duration: { value: 1, unit: "hours" } } })).json().data;
    const mod = (await server.inject({ method: "POST", url: `/tenant/courses/${course.id}/modules`, headers, payload: { title: "Test module" } })).json().data;
    item = (await server.inject({ method: "POST", url: `/tenant/modules/${mod.id}/content-items`, headers, payload: { type: "external_import", title: "Hand washing (test video)", payload: { url: "pending", sourceType: "scorm" } } })).json().data;
    if (!item?.id) throw new Error("could not create the lesson: " + JSON.stringify(item));

    const look = pickRandomVideoLook();
    if (!look) throw new Error("VIDEO_PROVIDER_AVATAR_POOL is empty or invalid");
    const model = await withDb((db) => resolveVideoModel(db, tenant.id));
    console.log(`Tenant ${tenant.name} · model ${model.label} · look ${look.styleId}/${look.voiceId}`);
    const [job] = await withDb((db) => createVideoJobs(db, { tenantId: tenant.id, userId: user.id, look, lessons: [{ contentItemId: item.id, script: SCRIPT }] }));
    jobId = job.jobId;
    console.log(`Queued job ${job.jobId} (course ${course.id})`);
    }

    const deadline = Date.now() + 20 * 60_000;
    let last = "";
    while (Date.now() < deadline) {
      await runVideoWorkerTick(pool, server.log, { tenantIds: [tenant.id] });
      const row = (await withDb((db) => db.execute(`select status, error_message, estimated_cost_usd, state from video_generation_jobs where id = '${jobId}'` as never))) as unknown as { rows: Record<string, unknown>[] };
      const j = row.rows[0];
      const scenes = ((j.state as { scenes?: { clip?: { outputUrl?: string } }[] })?.scenes ?? []);
      const line = `${j.status} · scenes ${scenes.length} · clips done ${scenes.filter((s) => s.clip?.outputUrl).length}`;
      if (line !== last) console.log(line);
      last = line;
      if (j.status !== "pending") {
        console.log(JSON.stringify({ status: j.status, error: j.error_message, estimatedCostUsd: j.estimated_cost_usd, courseId: course.id, contentItemId: item.id }));
        return;
      }
      await new Promise((r) => setTimeout(r, 5000));
    }
    console.log("Timed out waiting (the job is still queued and the dev server's worker will keep going).");
  } finally {
    await server.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
