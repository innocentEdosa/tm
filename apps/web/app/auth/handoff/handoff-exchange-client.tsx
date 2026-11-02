"use client";

// Client Component — redeems the one-time handoff token minted by the homepage's root-login form
// (apps/web/app/root-login-form.tsx) for a real tenant session cookie, now that the browser has
// navigated to this tenant's own subdomain (tm_tenant_session is host-only, so it can only ever be
// set here, not on the root domain where the user actually typed their password).
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

const API_BASE = "/tenant-api/tenant-auth";

export default function HandoffExchangeClient({ subdomain, token }: { subdomain: string; token: string }) {
  const router = useRouter();
  const [status, setStatus] = useState<"exchanging" | "failed">("exchanging");

  useEffect(() => {
    if (!token) {
      setStatus("failed");
      return;
    }

    // Scrub the token out of the visible/bookmarkable URL before the exchange even resolves.
    window.history.replaceState({}, "", "/auth/handoff");

    (async () => {
      try {
        const res = await fetch(`${API_BASE}/login-handoff/exchange?subdomain=${encodeURIComponent(subdomain)}`, {
          method: "POST",
          credentials: "include",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token }),
        });
        const json = (await res.json().catch(() => null)) as { data?: { mustChangePassword?: boolean } } | null;

        if (res.status === 200) {
          router.replace(json?.data?.mustChangePassword ? "/set-password" : "/dashboard");
          router.refresh();
          return;
        }
        setStatus("failed");
      } catch {
        setStatus("failed");
      }
    })();
    // Runs once per mount against the token this page was loaded with — not re-run on navigation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (status === "failed") {
    return (
      <main className="mx-auto flex min-h-screen max-w-sm flex-col justify-center px-6 py-12 text-center">
        <div className="banner-error">This login link is invalid or has expired.</div>
        <a href="/tenant" className="mt-6 text-sm font-medium text-cta hover:text-cta-hover">
          Back to login
        </a>
      </main>
    );
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-sm flex-col items-center justify-center px-6 py-12 text-center">
      <p className="text-body">Signing you in…</p>
    </main>
  );
}
