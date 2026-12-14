"use client";

// Client Component — the root-domain homepage's login form. Unlike tenant/tenant-login-form.tsx,
// the subdomain isn't known from the host (we're on the root domain), so the user types it. A
// successful submit never sets a cookie here (mint-only — see /tenant-auth/login-handoff and
// /tenant-auth/login-code/verify-handoff); it gets a short-lived handoff token back and does a full-page
// navigation to the tenant subdomain, where /auth/handoff redeems it for the real session cookie (that
// cookie is deliberately host-only, so it can only ever be set once the browser is actually on that
// subdomain). Once a workspace is typed, the sign-in methods it actually offers are looked up so the same
// shared panel the tenant page uses renders only those; until then (or if the lookup fails) it falls back
// to the original email + password form.
import { useEffect, useMemo, useState } from "react";
import { Input } from "@tm/ui";
import SignInPanel, { type SignInSuccess } from "@/app/_shared/sign-in/sign-in-panel";
import { resolveSignInOptions, type SignInOptions } from "@/app/_shared/sign-in/sign-in-options";

const DEFAULT_OPTIONS: SignInOptions = { emailPassword: true, emailCode: false, phonePassword: false, phoneCode: false };

export default function RootLoginForm() {
  const [workspace, setWorkspace] = useState("");
  const [options, setOptions] = useState<SignInOptions>(DEFAULT_OPTIONS);
  const normalizedWorkspace = useMemo(() => workspace.trim().toLowerCase(), [workspace]);

  useEffect(() => {
    if (!normalizedWorkspace) {
      setOptions(DEFAULT_OPTIONS);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/tenant-api/tenant-auth/login-options?subdomain=${encodeURIComponent(normalizedWorkspace)}`, {
          signal: controller.signal,
        });
        const json = (await res.json().catch(() => null)) as {
          data?: { enabledAuthMethods?: string[]; phoneCodeChannel?: string | null; codeLoginAvailable?: boolean };
        } | null;
        if (res.status === 200 && json?.data) {
          setOptions(resolveSignInOptions(json.data.enabledAuthMethods ?? [], json.data.phoneCodeChannel, json.data.codeLoginAvailable));
        } else {
          setOptions(DEFAULT_OPTIONS);
        }
      } catch {
        if (!controller.signal.aborted) setOptions(DEFAULT_OPTIONS);
      }
    }, 400);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [normalizedWorkspace]);

  function handleSuccess(result: SignInSuccess) {
    if (!result.token) return;
    const { protocol, hostname, port } = window.location;
    const portSuffix = port ? `:${port}` : "";
    window.location.href = `${protocol}//${normalizedWorkspace}.${hostname}${portSuffix}/auth/handoff?token=${encodeURIComponent(result.token)}`;
  }

  return (
    <div className="surface-card mx-auto w-full max-w-sm text-left">
      <h2 className="text-h2">Sign in</h2>
      <p className="mt-1 text-body">Log in to your organization&apos;s workspace.</p>

      <div className="mt-5">
        <Input
          label="Workspace"
          id="workspace"
          name="workspace"
          type="text"
          autoComplete="organization"
          hint="Your workspace subdomain, e.g. acmecorp"
          required
          value={workspace}
          onChange={(e) => setWorkspace(e.target.value)}
        />
      </div>

      {/* Keyed on the workspace so switching workspaces never carries a half-finished code step across. */}
      <SignInPanel key={normalizedWorkspace} subdomain={normalizedWorkspace} mode="handoff" options={options} onSuccess={handleSuccess} />
    </div>
  );
}
