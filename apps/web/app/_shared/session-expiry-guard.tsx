"use client";

// If the session ends while someone is using the app (it expired, or was revoked elsewhere), the next API call
// comes back 401 and the page would otherwise just show a vague error. This watches tenant API responses and, when
// the session really is gone, sends the user to the login page and clears the stale cookie (/session-expired).
import { useEffect } from "react";

// Pages that are meant to be used while signed out.
const SIGNED_OUT_PATHS = ["/login", "/tenant", "/forgot-password", "/reset-password", "/request-demo", "/platform", "/session-expired", "/i"];

export default function SessionExpiryGuard() {
  useEffect(() => {
    const original = window.fetch;
    let leaving = false;

    async function sessionIsGone(subdomain: string): Promise<boolean> {
      try {
        const res = await original(`/tenant-api/tenant-auth/me?subdomain=${encodeURIComponent(subdomain)}`, { credentials: "include" });
        return res.status === 401;
      } catch {
        return false; // can't tell (offline) — don't kick anyone out on a guess
      }
    }

    window.fetch = async (input, init) => {
      const response = await original(input, init);
      if (response.status !== 401 || leaving) return response;

      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      let url: URL;
      try {
        url = new URL(rawUrl, window.location.origin);
      } catch {
        return response;
      }
      const path = window.location.pathname;
      const isTenantApi = url.origin === window.location.origin && url.pathname.startsWith("/tenant-api/");
      const subdomain = url.searchParams.get("subdomain");
      if (!isTenantApi || !subdomain || url.pathname.endsWith("/tenant-auth/me")) return response;
      if (SIGNED_OUT_PATHS.some((p) => path === p || path.startsWith(`${p}/`))) return response;

      // A 401 can also mean "wrong password" (e.g. confirming a phone change), so only leave once the session
      // itself is confirmed gone.
      if (await sessionIsGone(subdomain)) {
        leaving = true;
        window.location.assign("/session-expired");
      }
      return response;
    };
    return () => {
      window.fetch = original;
    };
  }, []);

  return null;
}
