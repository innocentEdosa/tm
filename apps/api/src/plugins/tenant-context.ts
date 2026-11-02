import fp from "fastify-plugin";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import type { PoolClient } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";

const tenantClients = new WeakMap<FastifyRequest, PoolClient>();

/**
 * Opens one transaction per request that has an authenticated session, sets
 * `app.tenant_id` via `set_config(..., true)` (transaction-local, equivalent to `SET LOCAL`, but
 * safely parameterized rather than string-interpolated), and decorates `request.tenantDb` with a
 * Drizzle instance bound to that same client — so every query issued through `request.tenantDb`
 * runs inside the tenant-scoped transaction and is subject to RLS.
 *
 * The tenant id comes ONLY from `request.user.tenantId`, decorated by the (future) auth mechanism
 * from the server-verified session — never from a client-supplied header/body/query value
 * (constitution Principle I; research.md §2-3).
 *
 * Uses a dedicated pooled client per request (not the shared pool) because `SET LOCAL` must run
 * inside an explicit transaction on one physical connection: a plain `SET` on a pooled connection
 * would leak into whichever request the pool hands that connection to next.
 */
const tenantContextPlugin: FastifyPluginAsync = async (fastify) => {
  fastify.addHook("onRequest", async (request) => {
    if (!request.user) {
      return;
    }

    const client = await fastify.pg.pool.connect();
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [request.user.tenantId]);

    tenantClients.set(request, client);
    request.tenantDb = drizzle(client);
  });

  // COMMIT before the response is sent (`onSend`), not after it (`onResponse`). Committing afterwards
  // let a client act on a success response — fire its next request, or refetch — before the write was
  // visible to other connections, so a fast follow-up read could miss what it had just created.
  // Errors that reach `onError` are rolled back there first, which removes the client from the map,
  // so this hook only ever commits requests that produced a normal (including 4xx) reply.
  fastify.addHook("onSend", async (request, _reply, payload) => {
    const client = tenantClients.get(request);
    if (!client) return payload;
    tenantClients.delete(request);
    try {
      await client.query("COMMIT");
    } catch (err) {
      // A failed COMMIT leaves the connection in an unknown state — discard it rather than pooling it.
      client.release(err as Error);
      throw err;
    }
    client.release();
    return payload;
  });

  // Safety net: a reply that never went through `onSend` (e.g. a hijacked/aborted request) still
  // gets its transaction closed and its connection returned.
  fastify.addHook("onResponse", async (request) => {
    const client = tenantClients.get(request);
    if (!client) return;
    tenantClients.delete(request);
    try {
      await client.query("COMMIT");
    } finally {
      client.release();
    }
  });

  fastify.addHook("onError", async (request) => {
    const client = tenantClients.get(request);
    if (!client) return;
    tenantClients.delete(request);
    try {
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  });
};

export default fp(tenantContextPlugin, { name: "tenant-context" });
