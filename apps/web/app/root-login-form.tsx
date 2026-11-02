"use client";

// Client Component — the root-domain homepage's login form. Unlike tenant/tenant-login-form.tsx,
// the subdomain isn't known from the host (we're on the root domain), so the user types it. A
// successful submit never sets a cookie here (mint-only — see /tenant-auth/login-handoff); it gets
// a short-lived handoff token back and does a full-page navigation to the tenant subdomain, where
// /auth/handoff redeems it for the real session cookie (that cookie is deliberately host-only, so
// it can only ever be set once the browser is actually on that subdomain).
import { useState } from "react";
import { Button, Input } from "@tm/ui";

const API_BASE = "/tenant-api/tenant-auth";

export default function RootLoginForm() {
  const [workspace, setWorkspace] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [status, setStatus] = useState<"idle" | "loading" | "error">("idle");
  const [errorMessage, setErrorMessage] = useState("");

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setStatus("loading");
    setErrorMessage("");

    const normalizedWorkspace = workspace.trim().toLowerCase();

    try {
      const res = await fetch(`${API_BASE}/login-handoff?subdomain=${encodeURIComponent(normalizedWorkspace)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password }),
      });

      const json = (await res.json().catch(() => null)) as
        | { data?: { token?: string }; message?: string }
        | null;

      if (res.status === 200 && json?.data?.token) {
        const { protocol, hostname, port } = window.location;
        const portSuffix = port ? `:${port}` : "";
        window.location.href = `${protocol}//${normalizedWorkspace}.${hostname}${portSuffix}/auth/handoff?token=${encodeURIComponent(json.data.token)}`;
        return;
      }
      if (res.status === 429) {
        setErrorMessage(json?.message ?? "Too many failed attempts. Try again later.");
      } else {
        setErrorMessage(json?.message ?? "Invalid workspace, email, or password.");
      }
      setStatus("error");
    } catch {
      setErrorMessage("Couldn't reach the login service. Try again.");
      setStatus("error");
    }
  }

  return (
    <div className="surface-card mx-auto w-full max-w-sm text-left">
      <h2 className="text-h2">Sign in</h2>
      <p className="mt-1 text-body">Log in to your organization&apos;s workspace.</p>

      {status === "error" && (
        <div role="alert" className="banner-error mt-4">
          {errorMessage}
        </div>
      )}

      <form className="mt-5 space-y-4" onSubmit={handleSubmit}>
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
        <Input
          label="Email"
          id="email"
          name="email"
          type="email"
          autoComplete="username"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <Input
          label="Password"
          id="password"
          name="password"
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <Button type="submit" className="w-full" isLoading={status === "loading"}>
          Log in
        </Button>
      </form>
    </div>
  );
}
