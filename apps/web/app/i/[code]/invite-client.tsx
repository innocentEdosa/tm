"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Button, Input } from "@tm/ui";

const API_BASE = "/tenant-api/tenant-auth/invite";
const MIN_PASSWORD_LENGTH = 8;

interface InviteInfo {
  companyName: string;
  firstName: string;
  maskedPhone: string;
  needsPassword: boolean;
}

type Stage = "loading" | "invalid" | "ready" | "codeSent";

async function readMessage(res: Response, fallback: string): Promise<string> {
  const json = (await res.json().catch(() => null)) as { message?: string } | null;
  return json?.message ?? fallback;
}

export default function InviteClient({ subdomain, code }: { subdomain: string; code: string }) {
  const router = useRouter();
  const url = (path = "") => `${API_BASE}/${encodeURIComponent(code)}${path}?subdomain=${encodeURIComponent(subdomain)}`;

  const [stage, setStage] = useState<Stage>("loading");
  const [info, setInfo] = useState<InviteInfo | null>(null);
  const [challengeId, setChallengeId] = useState("");
  const [smsCode, setSmsCode] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [resendSeconds, setResendSeconds] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(url());
        if (cancelled) return;
        if (!res.ok) {
          setStage("invalid");
          return;
        }
        const json = (await res.json()) as { data: InviteInfo };
        setInfo(json.data);
        setStage("ready");
      } catch {
        if (!cancelled) setStage("invalid");
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code, subdomain]);

  useEffect(() => {
    if (resendSeconds <= 0) return;
    const t = setTimeout(() => setResendSeconds((s) => s - 1), 1000);
    return () => clearTimeout(t);
  }, [resendSeconds]);

  const sendCode = useCallback(async () => {
    setBusy(true);
    setError("");
    try {
      const res = await fetch(url("/send-code"), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      if (!res.ok) {
        const json = (await res.clone().json().catch(() => null)) as { retryAfterSeconds?: number } | null;
        if (json?.retryAfterSeconds) setResendSeconds(json.retryAfterSeconds);
        setError(await readMessage(res, "Couldn't send the code. Try again."));
        return;
      }
      const json = (await res.json()) as { data: { challengeId: string; resendAfterSeconds: number } };
      setChallengeId(json.data.challengeId);
      setResendSeconds(json.data.resendAfterSeconds);
      setSmsCode("");
      setStage("codeSent");
    } catch {
      setError("Couldn't reach the server. Try again.");
    } finally {
      setBusy(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code, subdomain]);

  async function complete(event: React.FormEvent) {
    event.preventDefault();
    setError("");
    if (info?.needsPassword) {
      if (newPassword.length < MIN_PASSWORD_LENGTH) return setError(`Choose a password of at least ${MIN_PASSWORD_LENGTH} characters.`);
      if (newPassword !== confirmPassword) return setError("Passwords don't match.");
    }
    setBusy(true);
    try {
      const res = await fetch(url("/complete"), {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ challengeId, code: smsCode, newPassword: info?.needsPassword ? newPassword : undefined }),
      });
      if (res.ok) {
        router.push("/dashboard");
        router.refresh();
        return;
      }
      if (res.status === 404) {
        setStage("invalid");
        return;
      }
      setError(await readMessage(res, "Couldn't verify your number. Try again."));
    } catch {
      setError("Couldn't reach the server. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="login-split">
      <div className="login-form-column">
        <div className="w-full max-w-sm">
          {stage === "loading" && (
            <div className="flex items-center gap-3 text-sm text-secondary">
              <span className="btn-spinner text-sky-600" aria-hidden="true" /> Checking your link…
            </div>
          )}

          {stage === "invalid" && (
            <>
              <h1 className="text-2xl font-bold tracking-tight text-primary">This link can&apos;t be used</h1>
              <p className="mt-3 text-sm text-secondary">
                It may have expired, or it has already been used. If you&apos;ve already set a password, you can{" "}
                <a className="font-medium text-cta underline" href="/login">
                  sign in
                </a>
                . Otherwise, ask your administrator to send you a new link.
              </p>
            </>
          )}

          {(stage === "ready" || stage === "codeSent") && info && (
            <>
              <span className="block truncate text-lg font-semibold tracking-tight text-primary capitalize">{info.companyName}</span>
              <h1 className="mt-4 text-2xl font-bold tracking-tight text-primary">
                Welcome, {info.firstName}
              </h1>
              <p className="mt-2 text-sm text-secondary">
                {info.needsPassword ? "Verify your number and choose a password to finish setting up your account." : "Verify your number to finish setting up."}
              </p>

              {error && (
                <div role="alert" className="banner-error mt-5">
                  {error}
                </div>
              )}

              {stage === "ready" && (
                <div className="mt-6 space-y-4">
                  <p className="text-sm text-slate-700">
                    We&apos;ll text a 6-digit code to <strong>{info.maskedPhone}</strong>.
                  </p>
                  <Button className="w-full" isLoading={busy} onClick={sendCode}>
                    Send code
                  </Button>
                </div>
              )}

              {stage === "codeSent" && (
                <form className="mt-6 space-y-5" onSubmit={complete}>
                  <p className="text-sm text-slate-700">
                    Enter the code we sent to <strong>{info.maskedPhone}</strong>.
                  </p>
                  <Input
                    label="Code"
                    id="invite-code"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    required
                    autoFocus
                    value={smsCode}
                    onChange={(e) => setSmsCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                  />
                  {info.needsPassword && (
                    <>
                      <Input
                        label="New password"
                        id="invite-password"
                        type="password"
                        autoComplete="new-password"
                        required
                        value={newPassword}
                        onChange={(e) => setNewPassword(e.target.value)}
                        hint={`At least ${MIN_PASSWORD_LENGTH} characters.`}
                      />
                      <Input
                        label="Confirm password"
                        id="invite-confirm"
                        type="password"
                        autoComplete="new-password"
                        required
                        value={confirmPassword}
                        onChange={(e) => setConfirmPassword(e.target.value)}
                      />
                    </>
                  )}
                  <Button type="submit" className="w-full" isLoading={busy} disabled={smsCode.length !== 6}>
                    {info.needsPassword ? "Verify and continue" : "Verify"}
                  </Button>
                  <button
                    type="button"
                    className="block text-sm font-medium text-cta hover:text-cta-hover disabled:text-slate-400"
                    disabled={resendSeconds > 0 || busy}
                    onClick={sendCode}
                  >
                    {resendSeconds > 0 ? `Resend code in ${resendSeconds}s` : "Resend code"}
                  </button>
                </form>
              )}
            </>
          )}
        </div>
      </div>

      <div className="login-brand-panel">
        <div aria-hidden="true" className="relative h-full w-full">
          <div className="login-brand-panel-glow -top-8 right-0 h-72 w-72" />
          <div className="login-brand-panel-glow bottom-0 left-8 h-56 w-56 bg-white/10" />
          <div className="login-brand-shape top-8 left-4 h-28 w-52 -rotate-3" />
          <div className="login-brand-shape top-32 left-28 h-24 w-56 rotate-2" />
          <div className="login-brand-shape top-[13.5rem] left-2 h-20 w-40 -rotate-1" />
        </div>
      </div>
    </main>
  );
}
