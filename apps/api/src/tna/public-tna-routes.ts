import type { FastifyPluginAsync } from "fastify";
import { and, eq, ilike, isNull } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { drizzle } from "drizzle-orm/node-postgres";
import { resolveTenantBySubdomain } from "../tenant-routing/resolve-tenant";
import { hashSessionToken } from "../platform-auth/session";
import { tnaAssignments } from "../db/schema/tna-assignments";
import { tnaExercises } from "../db/schema/tna-exercises";
import { departments } from "../db/schema/departments";
import { businessObjectives } from "../db/schema/business-objectives";
import { getFormFields } from "../custom-fields/field-key-uniqueness";
import { validateCustomFieldValues, writeCustomFieldValues } from "../custom-fields/save-values";
import { getEffectiveForm } from "../form-builder/get-effective-form";
import { searchPeopleAndRoles } from "../form-builder/people-search";
import {
  TNA_RESPONSE_FORM_KEY,
  isExerciseOpenForSubmission,
  validateDraftValues,
  finalizeSubmittedResponse,
  listTnaResponses,
  getOrCreateDraftResponse,
  getWritableResponse,
} from "./tna-shared";
import type { Db } from "../db/client";

interface ResolvedAssignment {
  id: string;
  userId: string;
  departmentId: string | null;
  status: "pending" | "submitted";
  submittedAt: Date | null;
  exerciseId: string;
  exerciseTitle: string;
  exerciseDescription: string | null;
  exerciseStatus: string;
  endDate: string;
  exerciseCreatedByUserId: string | null;
}

/** How long after the deadline a magic link keeps working (to read what was submitted). A link also
 * stops working once the exercise is committed — the finalized record, nothing left to act on. */
const MAGIC_LINK_GRACE_DAYS = 30;

function isLinkExpired(exerciseStatus: string, endDate: string): boolean {
  if (exerciseStatus === "committed") return true;
  const expiresAt = new Date(`${endDate}T00:00:00Z`).getTime() + (MAGIC_LINK_GRACE_DAYS + 1) * 86_400_000;
  return Date.now() > expiresAt;
}

/** Rate-limit buckets are keyed by the link's own token (falling back to the client IP): the threat is
 * a leaked link being used to hammer these endpoints, and behind a proxy the IP alone would put every
 * participant in one shared bucket. */
function rateLimitKey(request: FastifyRequest): string {
  const token = (request.query as { token?: string } | undefined)?.token;
  return token ? `tna:${token}` : `ip:${request.ip}`;
}
const GENERAL_LIMIT = { max: 120, timeWindow: "1 minute", keyGenerator: rateLimitKey };
const SEARCH_LIMIT = { max: 30, timeWindow: "1 minute", keyGenerator: rateLimitKey };

type Outcome<T> = { ok: true; result: T } | { ok: false; code: number; message: string };

/**
 * No-login magic-link access to a TNA response (tenant-tna-routes.ts's `notifyTnaParticipants`
 * mints the raw token, mailed once, never stored). Every route here resolves its own tenant-scoped
 * connection from a client-supplied `subdomain` — the same "resolve tenant first, hand-roll a
 * `set_config('app.tenant_id', ...)` transaction on `fastify.pg.pool` directly" pattern
 * `tenant-auth-routes.ts`'s forgot/reset-password routes already established, since `request.tenantDb`
 * (tenant-context.ts) only exists for an authenticated `request.user` — there is deliberately no
 * session here at all. The token itself (matched by its hash, mirroring `password_reset_tokens`) is
 * the sole authorization: whoever holds the raw token can view/manage every response on that one
 * assignment, nothing else, matching the ownership-based access the session-authenticated
 * `/tenant/tna-assignments/*` routes already grant an assignment's own owner.
 */
const publicTnaRoutes: FastifyPluginAsync = async (fastify) => {
  async function withAssignment<T>(
    subdomain: string | undefined,
    token: string | undefined,
    fn: (db: Db, tenantId: string, assignment: ResolvedAssignment) => Promise<T>,
  ): Promise<Outcome<T>> {
    if (!subdomain || !token) {
      return { ok: false, code: 400, message: "Invalid link" };
    }
    const resolved = await resolveTenantBySubdomain(fastify.pg.pool, subdomain);
    if (resolved.state !== "valid" || !resolved.tenantId) {
      return { ok: false, code: 404, message: "This link is invalid or has expired." };
    }
    const tenantId = resolved.tenantId;

    const client = await fastify.pg.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      const db = drizzle(client);

      const [row] = await db
        .select({
          id: tnaAssignments.id,
          userId: tnaAssignments.userId,
          departmentId: tnaAssignments.departmentId,
          status: tnaAssignments.status,
          submittedAt: tnaAssignments.submittedAt,
          exerciseId: tnaExercises.id,
          exerciseTitle: tnaExercises.title,
          exerciseDescription: tnaExercises.description,
          exerciseStatus: tnaExercises.status,
          endDate: tnaExercises.endDate,
          exerciseCreatedByUserId: tnaExercises.createdByUserId,
        })
        .from(tnaAssignments)
        .innerJoin(tnaExercises, eq(tnaExercises.id, tnaAssignments.tnaExerciseId))
        .where(eq(tnaAssignments.magicLinkTokenHash, hashSessionToken(token)));

      if (!row || isLinkExpired(row.exerciseStatus, row.endDate)) {
        await client.query("COMMIT");
        return { ok: false, code: 404, message: "This link is invalid or has expired." };
      }

      const result = await fn(db, tenantId, row as ResolvedAssignment);
      await client.query("COMMIT");
      return { ok: true, result };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  // GET /public/tna-assignments?token=&subdomain= — everything the magic-link landing page needs
  // in one call: the assignment's own state, the exercise it belongs to, every response filed so far
  // (a department can have more than one training need, so this can be more than one), and the
  // effective `tna_response` form definition (the authenticated equivalent gets the latter from a
  // *separate*, session-gated `GET /tenant/forms/:formKey/effective` call via `useEffectiveForm` —
  // not reachable here with no session, so it's bundled into this response instead rather than
  // standing up a second public form-definition endpoint).
  fastify.get<{ Querystring: { token?: string; subdomain?: string } }>("/public/tna-assignments", { config: { rateLimit: GENERAL_LIMIT } }, async (request, reply) => {
    const outcome = await withAssignment(request.query.subdomain, request.query.token, async (db, tenantId, assignment) => {
      const [department] = assignment.departmentId
        ? await db.select({ name: departments.name }).from(departments).where(eq(departments.id, assignment.departmentId))
        : [];
      const responses = await listTnaResponses(db, assignment.id);
      const form = await getEffectiveForm(db, TNA_RESPONSE_FORM_KEY, tenantId);
      return {
        id: assignment.id,
        departmentName: department?.name ?? null,
        status: assignment.status,
        submittedAt: assignment.submittedAt,
        exerciseTitle: assignment.exerciseTitle,
        exerciseDescription: assignment.exerciseDescription,
        exerciseStatus: assignment.exerciseStatus,
        endDate: assignment.endDate,
        responses,
        form,
      };
    });
    if (!outcome.ok) return reply.code(outcome.code).send({ success: false, message: outcome.message });
    return { success: true, data: outcome.result };
  });

  // POST /public/tna-assignments/responses?token=&subdomain= — start a new response, no login
  // required. Idempotent — if one is already open (`draft`), that same one is returned.
  fastify.post<{ Querystring: { token?: string; subdomain?: string } }>(
    "/public/tna-assignments/responses",
    { config: { rateLimit: GENERAL_LIMIT } },
    async (request, reply) => {
      const outcome = await withAssignment(request.query.subdomain, request.query.token, async (db, tenantId, assignment) => {
        if (!isExerciseOpenForSubmission(assignment.exerciseStatus, assignment.endDate)) {
          return { blocked: "This Training Needs Analysis is not currently accepting responses." as string | null, response: null };
        }
        const response = await getOrCreateDraftResponse(db, tenantId, assignment.id);
        return { blocked: null, response };
      });
      if (!outcome.ok) return reply.code(outcome.code).send({ success: false, message: outcome.message });
      if (outcome.result.blocked) return reply.code(409).send({ success: false, message: outcome.result.blocked });
      return reply.code(201).send({ success: true, data: outcome.result.response });
    },
  );

  // PATCH /public/tna-assignments/responses/:responseId?token=&subdomain= — save progress on one
  // response, no login required. Same still-draft/open-for-submission rules as the
  // session-authenticated PATCH.
  fastify.patch<{ Params: { responseId: string }; Querystring: { token?: string; subdomain?: string }; Body: { values?: Record<string, unknown> } }>(
    "/public/tna-assignments/responses/:responseId",
    { config: { rateLimit: GENERAL_LIMIT } },
    async (request, reply) => {
      const outcome = await withAssignment(request.query.subdomain, request.query.token, async (db, tenantId, assignment) => {
        if (!isExerciseOpenForSubmission(assignment.exerciseStatus, assignment.endDate)) {
          return { blocked: "This Training Needs Analysis is not currently accepting responses.", errors: null as { fieldKey: string; message: string }[] | null };
        }
        const response = await getWritableResponse(db, assignment.id, request.params.responseId);
        if (!response) {
          return { blocked: "This response has already been submitted.", errors: null };
        }
        const values = request.body?.values ?? {};
        const fields = await getFormFields(db, TNA_RESPONSE_FORM_KEY);
        const draftErrors = validateDraftValues(values, fields);
        if (draftErrors.length > 0) return { blocked: null, errors: draftErrors };
        await writeCustomFieldValues(db, tenantId, TNA_RESPONSE_FORM_KEY, response.id, values, fields);
        return { blocked: null, errors: null };
      });
      if (!outcome.ok) return reply.code(outcome.code).send({ success: false, message: outcome.message });
      if (outcome.result.blocked) return reply.code(409).send({ success: false, message: outcome.result.blocked });
      if (outcome.result.errors) return reply.code(422).send({ success: false, errors: outcome.result.errors });
      return { success: true, data: { id: request.params.responseId } };
    },
  );

  // POST /public/tna-assignments/responses/:responseId/submit?token=&subdomain= — validate + lock
  // one response, no login required. Same required-field validation and terminal-lock behavior as
  // the session-authenticated submit; more responses can still be started afterward.
  fastify.post<{ Params: { responseId: string }; Querystring: { token?: string; subdomain?: string }; Body: { values?: Record<string, unknown> } }>(
    "/public/tna-assignments/responses/:responseId/submit",
    { config: { rateLimit: GENERAL_LIMIT } },
    async (request, reply) => {
      const outcome = await withAssignment(request.query.subdomain, request.query.token, async (db, tenantId, assignment) => {
        if (!isExerciseOpenForSubmission(assignment.exerciseStatus, assignment.endDate)) {
          return { blocked: "This Training Needs Analysis is not currently accepting responses." as string | null, errors: null as { fieldKey: string; message: string }[] | null };
        }
        const response = await getWritableResponse(db, assignment.id, request.params.responseId);
        if (!response) {
          return { blocked: "This response has already been submitted.", errors: null };
        }
        const values = request.body?.values ?? {};
        const fields = await getFormFields(db, TNA_RESPONSE_FORM_KEY);
        const errors = validateCustomFieldValues(values, fields);
        if (errors.length > 0) {
          return { blocked: null, errors };
        }
        await writeCustomFieldValues(db, tenantId, TNA_RESPONSE_FORM_KEY, response.id, values, fields);
        await finalizeSubmittedResponse(db, {
          tenantId,
          exerciseId: assignment.exerciseId,
          exerciseTitle: assignment.exerciseTitle,
          assignmentId: assignment.id,
          responseId: response.id,
          participantUserId: assignment.userId,
          exerciseCreatedByUserId: assignment.exerciseCreatedByUserId,
        });
        return { blocked: null, errors: null };
      });
      if (!outcome.ok) return reply.code(outcome.code).send({ success: false, message: outcome.message });
      if (outcome.result.blocked) return reply.code(409).send({ success: false, message: outcome.result.blocked });
      if (outcome.result.errors) return reply.code(422).send({ success: false, errors: outcome.result.errors });
      return { success: true, data: { id: request.params.responseId } };
    },
  );

  // GET /public/tna-assignments/people-search?token=&subdomain=&search= — backs the magic-link
  // response form's "Affected Individuals" (`people_select`) picker. Routed through the exact
  // same `withAssignment` token check as every other route in this file — the raw magic-link
  // token is the only authorization here (no session, no permission check possible), so a search
  // request is only ever answered once a valid token has resolved a real tenant; nothing here
  // trusts a client-supplied `subdomain` beyond using it to locate which tenant to validate the
  // token against.
  fastify.get<{ Querystring: { token?: string; subdomain?: string; search?: string } }>(
    "/public/tna-assignments/people-search",
    { config: { rateLimit: SEARCH_LIMIT } },
    async (request, reply) => {
      const trimmed = request.query.search?.trim();
      if (!trimmed) {
        return reply.code(400).send({ success: false, message: "search is required" });
      }
      const outcome = await withAssignment(request.query.subdomain, request.query.token, async (db) => {
        // A magic link is not a login: never reveal people's email addresses through it — names
        // and roles are enough to pick who a response is about.
        const results = await searchPeopleAndRoles(db, trimmed);
        return results.map(({ sublabel: _sublabel, ...rest }) => rest);
      });
      if (!outcome.ok) return reply.code(outcome.code).send({ success: false, message: outcome.message });
      return { success: true, data: outcome.result };
    },
  );

  // GET /public/tna-assignments/business-objectives?token=&subdomain=&search= — backs the
  // magic-link response form's "Business Objective" (`entity_select`) picker. Same token-only
  // authorization as every other route here; only active (non-archived) objectives are ever
  // offered, matching the session-authenticated `GET /tenant/business-objectives` list's own
  // `archivedAt IS NULL` filter.
  fastify.get<{ Querystring: { token?: string; subdomain?: string; search?: string } }>(
    "/public/tna-assignments/business-objectives",
    { config: { rateLimit: SEARCH_LIMIT } },
    async (request, reply) => {
      const trimmed = request.query.search?.trim();
      const outcome = await withAssignment(request.query.subdomain, request.query.token, async (db) => {
        const condition = trimmed ? and(isNull(businessObjectives.archivedAt), ilike(businessObjectives.title, `%${trimmed}%`)) : isNull(businessObjectives.archivedAt);
        return db
          .select({ id: businessObjectives.id, title: businessObjectives.title })
          .from(businessObjectives)
          .where(condition)
          .orderBy(businessObjectives.title)
          .limit(50);
      });
      if (!outcome.ok) return reply.code(outcome.code).send({ success: false, message: outcome.message });
      return { success: true, data: outcome.result };
    },
  );
};

export default publicTnaRoutes;
