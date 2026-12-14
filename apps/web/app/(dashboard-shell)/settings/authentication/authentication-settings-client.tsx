"use client";

import { useEffect, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Button, Toggle } from "@tm/ui";

const API_BASE = "/tenant-api/tenant-auth";

interface MethodGroup {
  title: string;
  options: { key: string; label: string; description: string }[];
}

const GROUPS: MethodGroup[] = [
  {
    title: "Email",
    options: [
      { key: "email_password", label: "Email & password", description: "Sign in with an email address and password." },
      { key: "email_code", label: "Email & verification code", description: "Sign in with a 6-digit code sent to their email — no password needed." },
    ],
  },
  {
    title: "Phone number",
    options: [
      { key: "phone_password", label: "Phone number & password", description: "Sign in with a verified phone number and password." },
      { key: "phone_code", label: "Phone number & verification code", description: "Sign in with a 6-digit code sent to a verified phone number." },
    ],
  },
  {
    title: "Third-party sign-in",
    options: [
      { key: "microsoft", label: "Microsoft", description: "Sign in with a Microsoft account." },
      { key: "google_workspace", label: "Google Workspace", description: "Sign in with Google Workspace." },
      { key: "zoho", label: "Zoho", description: "Sign in with Zoho." },
    ],
  },
];

/** The sign-in methods that actually work today — third-party values can be saved but can't stand alone. */
const WORKING_METHODS = ["email_password", "email_code", "phone_password", "phone_code"];

const CHANNEL_LABELS: Record<string, string> = { sms: "SMS", whatsapp: "WhatsApp" };

class ForbiddenError extends Error {}

interface AuthSettings {
  methods: string[];
  phoneCodeChannel: string | null;
  codeLoginConfigured: boolean;
  channels: { channel: string; available: boolean }[];
}

async function fetchSettings(subdomain: string): Promise<AuthSettings> {
  const res = await fetch(`${API_BASE}/settings/methods?subdomain=${encodeURIComponent(subdomain)}`, {
    credentials: "include",
  });
  if (res.status === 401 || res.status === 403) throw new ForbiddenError();
  if (!res.ok) throw new Error("load-failed");
  return ((await res.json()) as { data: AuthSettings }).data;
}

export default function AuthenticationSettingsClient({ subdomain }: { subdomain: string }) {
  const queryClient = useQueryClient();
  const settingsQuery = useQuery({
    queryKey: ["auth-settings-methods", subdomain],
    queryFn: () => fetchSettings(subdomain),
    retry: false,
  });
  const [methods, setMethods] = useState<string[]>([]);
  const [channel, setChannel] = useState<string>("");
  const [saveStatus, setSaveStatus] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [saveError, setSaveError] = useState("");

  const settings = settingsQuery.data;
  useEffect(() => {
    if (!settings) return;
    setMethods(settings.methods);
    setChannel(settings.phoneCodeChannel ?? settings.channels.find((c) => c.available)?.channel ?? "");
  }, [settings]);

  const saveMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`${API_BASE}/settings/methods?subdomain=${encodeURIComponent(subdomain)}`, {
        method: "PUT",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ methods, ...(methods.includes("phone_code") ? { phoneCodeChannel: channel } : {}) }),
      });
      if (!res.ok) {
        const json = (await res.json().catch(() => null)) as { message?: string } | null;
        throw new Error(json?.message ?? "Couldn't save changes. Try again.");
      }
    },
    onSuccess: () => {
      setSaveStatus("saved");
      queryClient.invalidateQueries({ queryKey: ["auth-settings-methods", subdomain] });
    },
    onError: (err: Error) => {
      setSaveError(err.message || "Couldn't reach the server. Try again.");
      setSaveStatus("error");
    },
  });

  function toggleMethod(key: string, checked: boolean) {
    setMethods((prev) => (checked ? [...prev, key] : prev.filter((m) => m !== key)));
    setSaveStatus("idle");
  }

  if (settingsQuery.isPending) {
    return (
      <main className="mx-auto max-w-2xl px-6 py-12">
        <p className="text-sm text-slate-600">Loading…</p>
      </main>
    );
  }

  if (settingsQuery.error instanceof ForbiddenError) {
    return (
      <main className="mx-auto max-w-2xl px-6 py-12">
        <div className="banner-error">
          You don&apos;t have permission to manage authentication settings for this workspace.
        </div>
      </main>
    );
  }

  if (settingsQuery.error || !settings) {
    return (
      <main className="mx-auto max-w-2xl px-6 py-12">
        <div className="banner-error">Couldn&apos;t load authentication settings. Try refreshing.</div>
      </main>
    );
  }

  const usableChannels = settings.channels.filter((c) => c.available);
  const hasWorkingMethod = methods.some((m) => WORKING_METHODS.includes(m));
  const phoneCodeBlockedReason = !settings.codeLoginConfigured
    ? "Verification codes aren't set up on this server yet."
    : usableChannels.length === 0
      ? "No SMS or WhatsApp delivery is set up on this server yet."
      : null;

  /** Why a toggle can't be switched ON (turning an enabled one off is always allowed). */
  function disabledReason(key: string): string | null {
    if (methods.includes(key)) return null;
    if (key === "email_code" && !settings!.codeLoginConfigured) return "Verification codes aren't set up on this server yet.";
    if (key === "phone_code") return phoneCodeBlockedReason;
    return null;
  }

  return (
    <main className="mx-auto max-w-2xl px-6 py-12">
      <h1 className="text-3xl font-bold tracking-tight text-primary">Authentication settings</h1>
      <p className="mt-2 text-sm text-slate-600">
        Choose which sign-in methods are available to your team. Any combination can be active at once.
      </p>

      {GROUPS.map((group) => (
        <section key={group.title} className="mt-8">
          <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-500">{group.title}</h2>
          <div className="surface-card mt-2 divide-y divide-border">
            {group.options.map((option) => {
              const reason = disabledReason(option.key);
              return (
                <div key={option.key}>
                  <Toggle
                    label={option.label}
                    description={option.description}
                    checked={methods.includes(option.key)}
                    disabled={reason !== null}
                    onChange={(checked) => toggleMethod(option.key, checked)}
                  />
                  {reason && <p className="-mt-1 pb-3 text-sm text-slate-500">{reason}</p>}
                  {option.key === "phone_code" && methods.includes("phone_code") && (
                    <div className="pb-3">
                      <label htmlFor="phone-code-channel" className="field-label">
                        Send codes by
                      </label>
                      <select
                        id="phone-code-channel"
                        className="field-input max-w-xs"
                        value={channel}
                        onChange={(e) => {
                          setChannel(e.target.value);
                          setSaveStatus("idle");
                        }}
                      >
                        {settings.channels.map((c) => (
                          <option key={c.channel} value={c.channel} disabled={!c.available}>
                            {CHANNEL_LABELS[c.channel] ?? c.channel}
                            {c.available ? "" : " (not set up)"}
                          </option>
                        ))}
                      </select>
                      <p className="field-hint mt-1">Users receive their code through this one channel.</p>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      ))}

      {!hasWorkingMethod && (
        <p className="field-error mt-3">
          Keep at least one email or phone sign-in method enabled — third-party sign-in alone would lock your team out.
        </p>
      )}
      {saveStatus === "error" && <p className="field-error mt-3">{saveError}</p>}
      {saveStatus === "saved" && <p className="mt-3 text-sm text-green-700">Saved.</p>}

      <Button
        className="mt-6"
        onClick={() => {
          setSaveStatus("saving");
          setSaveError("");
          saveMutation.mutate();
        }}
        disabled={!hasWorkingMethod || (methods.includes("phone_code") && !channel)}
        isLoading={saveStatus === "saving"}
      >
        Save changes
      </Button>
    </main>
  );
}
