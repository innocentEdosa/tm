import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { getTenantSession } from "@/lib/tenant-session";

/**
 * Server Component. Reads `x-tenant-subdomain` (set only by middleware.ts, never client-settable —
 * Spec 4) — middleware rewrites every tenant subdomain's bare "/" here.
 *
 * Pure routing gate now — the login form itself moved to `/login` (shared with the root domain) so
 * the bare "/" can host the marketing homepage instead (app/page.tsx). Dozens of pages across the
 * app already `redirect("/tenant")` as their "not authenticated" fallback; rather than touch every
 * one of those call sites, this page keeps acting as the stable landing gate they all point at —
 * it just forwards an unauthenticated visitor one hop further, to `/login`, instead of rendering the
 * form inline.
 *
 * - No session, or session invalid: redirects to `/login` (only the auth methods actually enabled
 *   for this tenant render there — spec FR-007).
 * - Valid session, still must change password: redirects to /set-password (FR-013a).
 * - Valid session, real password set: redirects to /dashboard (Role-Based Dashboard Shell spec).
 */
export default async function TenantLandingPage() {
  const headerList = await headers();
  const subdomain = headerList.get("x-tenant-subdomain");

  if (!subdomain) {
    return (
      <main className="mx-auto flex min-h-screen max-w-2xl flex-col items-center justify-center px-6 text-center">
        <h1 className="text-3xl font-bold tracking-tight text-primary">Welcome</h1>
        <p className="mt-2 text-sm text-slate-600">Your organization&apos;s workspace is set up.</p>
      </main>
    );
  }

  const session = await getTenantSession(subdomain);
  if (!session.authenticated) {
    // A cookie that no longer resolves to a session is an expired/revoked sign-in: clear it on the way to the
    // login page, so it isn't sent (and rejected) on every request from now on.
    const hasStaleCookie = (await cookies()).has("tm_tenant_session");
    redirect(hasStaleCookie ? "/session-expired" : "/login");
  }
  redirect(session.mustChangePassword ? "/set-password" : "/dashboard");
}
