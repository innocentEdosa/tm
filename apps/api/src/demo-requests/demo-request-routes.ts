import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { demoRequests } from "../db/schema/demo-requests";
import { sendMail } from "../mail/send-mail";
import { buildDemoRequestNotificationEmail } from "../mail/email-templates";

interface DemoRequestBody {
  fullName?: string;
  workEmail?: string;
  companyName?: string;
  country?: string;
  phone?: string;
  teamSize?: string;
  message?: string;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function validationError(body: DemoRequestBody): string | undefined {
  if (!body.fullName?.trim()) return "Name is required";
  if (!body.workEmail?.trim() || !EMAIL_RE.test(body.workEmail.trim())) return "A valid work email is required";
  if (!body.companyName?.trim()) return "Company name is required";
  return undefined;
}

// Keyed by IP (no session/token exists yet on the public marketing site to key on instead) —
// mirrors public-tna-routes.ts's own rate-limit posture for a token-less public endpoint.
function rateLimitKey(request: FastifyRequest): string {
  return request.ip;
}

/**
 * Public, unauthenticated — reached from the root-domain homepage's "Request a demo" form, before
 * any tenant/session context exists (same platform-connection-context posture as
 * provisioning-routes.ts, just without the Super Admin gate since anyone can submit this one).
 * Stores the submission (durable record even if the notification email is unconfigured or fails —
 * sendMail() never throws, Email API Mailer spec) and best-effort notifies
 * `DEMO_REQUEST_NOTIFY_EMAIL`. There's no in-app review UI for these rows yet; an admin follows up
 * by reading the notification email and replying to the requester's work email directly.
 */
const demoRequestRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.post<{ Body: DemoRequestBody }>(
    "/demo-requests",
    { config: { rateLimit: { max: 5, timeWindow: "10 minutes", keyGenerator: rateLimitKey } } },
    async (request, reply) => {
      const body = request.body ?? {};
      const error = validationError(body);
      if (error) {
        return reply.code(400).send({ success: false, message: error });
      }

      const fullName = body.fullName!.trim();
      const workEmail = body.workEmail!.trim();
      const companyName = body.companyName!.trim();
      const country = body.country?.trim() || null;
      const phone = body.phone?.trim() || null;
      const teamSize = body.teamSize?.trim() || null;
      const message = body.message?.trim() || null;

      await fastify.db
        .insert(demoRequests)
        .values({ fullName, workEmail, companyName, country, phone, teamSize, message });

      const notifyEmail = process.env.DEMO_REQUEST_NOTIFY_EMAIL;
      if (notifyEmail) {
        const { subject, text, html } = buildDemoRequestNotificationEmail({
          fullName,
          workEmail,
          companyName,
          country,
          phone,
          teamSize,
          message,
        });
        await sendMail({ to: notifyEmail, subject, text, html });
      }

      return reply.code(201).send({ success: true });
    },
  );
};

export default demoRequestRoutes;
