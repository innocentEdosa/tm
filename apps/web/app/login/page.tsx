import Link from "next/link";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getTenantSession } from "@/lib/tenant-session";
import TenantLoginForm from "@/app/tenant/tenant-login-form";
import RootLoginForm from "@/app/root-login-form";

const API_ORIGIN = process.env.API_ORIGIN ?? "http://localhost:3001";

/**
 * Server Component, shared by both hosts — middleware.ts only rewrites a tenant subdomain's bare
 * "/" (to `/tenant`); every other path, including this one, reaches the matching `app/` file
 * unmodified on both the root domain and every tenant subdomain. `x-tenant-subdomain` is set only by
 * middleware, never client-settable, and only ever present on a tenant subdomain request — its
 * absence is exactly how the root-domain branch below is reached.
 *
 * Root domain: the workspace-picker login form (RootLoginForm) — moved here from `/` (app/page.tsx)
 * so the bare homepage can be the marketing page instead.
 * Tenant subdomain: the same config-driven tenant login (TenantLoginForm) that used to render
 * inline on the tenant's own "/" — only the auth methods actually enabled for this tenant render
 * (spec FR-007). `/tenant` (reached via the "/" rewrite) now redirects here for an unauthenticated
 * visitor instead of rendering the form itself.
 */
export default async function LoginPage() {
  const headerList = await headers();
  const subdomain = headerList.get("x-tenant-subdomain");

  if (!subdomain) {
    return (
      <main className="flex min-h-screen flex-col bg-white">
        <header className="border-b border-border">
          <div className="mx-auto flex max-w-6xl items-center px-6 py-4">
            <Link href="/" className="flex items-center gap-2">
              <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary text-sm font-bold text-white">
                G
              </span>
              <span className="font-heading text-lg font-bold text-primary">GlacierHCM</span>
            </Link>
          </div>
        </header>

        <section className="flex flex-1 items-center justify-center px-6 py-16">
          <RootLoginForm />
        </section>

        <footer className="border-t border-border">
          <div className="mx-auto max-w-6xl px-6 py-8 text-center text-caption">
            © {new Date().getFullYear()} GlacierHCM. All rights reserved.
          </div>
        </footer>
      </main>
    );
  }

  const session = await getTenantSession(subdomain);
  if (session.authenticated) {
    redirect(session.mustChangePassword ? "/set-password" : "/dashboard");
  }

  const resolveRes = await fetch(
    `${API_ORIGIN}/tenant-routing/resolve?subdomain=${encodeURIComponent(subdomain)}`,
    { cache: "no-store" },
  );
  const resolveBody = (await resolveRes.json().catch(() => null)) as {
    data?: { tenantName?: string; enabledAuthMethods?: string[]; phoneCodeChannel?: string | null; codeLoginAvailable?: boolean };
  } | null;

  return (
    <TenantLoginForm
      subdomain={subdomain}
      tenantName={resolveBody?.data?.tenantName ?? subdomain}
      enabledAuthMethods={resolveBody?.data?.enabledAuthMethods ?? []}
      phoneCodeChannel={resolveBody?.data?.phoneCodeChannel ?? null}
      codeLoginAvailable={resolveBody?.data?.codeLoginAvailable ?? false}
    />
  );
}
