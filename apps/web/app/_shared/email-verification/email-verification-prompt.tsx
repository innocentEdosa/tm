"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Button, Input, Modal } from "@tm/ui";

const API_BASE = "/tenant-api/tenant-auth/email";
const DISMISS_KEY = "tm_email_prompt_dismissed";

type Step = "address" | "code";

async function readMessage(res: Response, fallback: string): Promise<{ message: string; retryAfterSeconds?: number }> {
  const json = (await res.json().catch(() => null)) as { message?: string; retryAfterSeconds?: number } | null;
  return { message: json?.message ?? fallback, retryAfterSeconds: json?.retryAfterSeconds };
}

/**
 * Asks a signed-in member with no VERIFIED email to add or verify one. Only a verified address receives
 * notification emails; sign-in messages are unaffected. Dismissible for the rest of the browser session
 * (phone-only staff may never use email), and it comes back next time they sign in.
 */
export function EmailVerificationPrompt({ subdomain, email }: { subdomain: string; email: string | null }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<Step>("address");
  const [address, setAddress] = useState(email ?? "");
  const [challengeId, setChallengeId] = useState("");
  const [destination, setDestination] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [resendSeconds, setResendSeconds] = useState(0);
  const [done, setDone] = useState(false);

  useEffect(() => {
    if (sessionStorage.getItem(DISMISS_KEY) !== "1") setOpen(true);
  }, []);

  useEffect(() => {
    if (resendSeconds <= 0) return;
    const t = setTimeout(() => setResendSeconds((s) => s - 1), 1000);
    return () => clearTimeout(t);
  }, [resendSeconds]);

  function dismiss() {
    sessionStorage.setItem(DISMISS_KEY, "1");
    setOpen(false);
  }

  async function sendCode() {
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`${API_BASE}/start?subdomain=${encodeURIComponent(subdomain)}`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(address.trim() && address.trim() !== email ? { email: address.trim() } : {}),
      });
      if (!res.ok) {
        const { message, retryAfterSeconds } = await readMessage(res, "Couldn't send the code. Try again.");
        if (retryAfterSeconds) setResendSeconds(retryAfterSeconds);
        setError(message);
        return;
      }
      const json = (await res.json()) as { data: { challengeId: string; destination: string; resendAfterSeconds: number } };
      setChallengeId(json.data.challengeId);
      setDestination(json.data.destination);
      setResendSeconds(json.data.resendAfterSeconds);
      setCode("");
      setStep("code");
    } catch {
      setError("Couldn't reach the server. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function confirm(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`${API_BASE}/confirm?subdomain=${encodeURIComponent(subdomain)}`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ challengeId, code }),
      });
      if (!res.ok) {
        setError((await readMessage(res, "Couldn't verify the code. Try again.")).message);
        return;
      }
      setDone(true);
      router.refresh();
    } catch {
      setError("Couldn't reach the server. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const title = done ? "Email verified" : email ? "Verify your email" : "Add your email";

  return (
    <Modal open={open} onClose={dismiss} title={title}>
      {done ? (
        <div className="space-y-4">
          <p className="text-sm text-secondary">Thanks — you&apos;ll now get email notifications from your organization.</p>
          <div className="flex justify-end">
            <Button onClick={() => setOpen(false)}>Done</Button>
          </div>
        </div>
      ) : step === "address" ? (
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            void sendCode();
          }}
        >
          <p className="text-sm text-secondary">
            {email
              ? "Verify your email address to get notifications, like assignments and reminders, by email."
              : "Add an email address to get notifications, like assignments and reminders, by email."}{" "}
            Sign-in messages aren&apos;t affected.
          </p>
          {error && <div role="alert" className="banner-error">{error}</div>}
          <Input label="Email" type="email" required autoComplete="email" value={address} onChange={(e) => setAddress(e.target.value)} />
          <div className="flex items-center justify-end gap-3">
            <button type="button" className="text-sm font-medium text-slate-500 hover:text-slate-700" onClick={dismiss}>
              Remind me later
            </button>
            <Button type="submit" isLoading={busy}>
              Send code
            </Button>
          </div>
        </form>
      ) : (
        <form className="space-y-4" onSubmit={confirm}>
          <p className="text-sm text-secondary">
            Enter the 6-digit code we sent to <strong>{destination}</strong>.
          </p>
          {error && <div role="alert" className="banner-error">{error}</div>}
          <Input
            label="Code"
            id="email-verify-code"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            required
            autoFocus
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
          />
          <div className="flex items-center justify-between gap-3">
            <button
              type="button"
              className="text-sm font-medium text-cta hover:text-cta-hover disabled:text-slate-400"
              disabled={resendSeconds > 0 || busy}
              onClick={() => void sendCode()}
            >
              {resendSeconds > 0 ? `Resend code in ${resendSeconds}s` : "Resend code"}
            </button>
            <div className="flex items-center gap-3">
              <button type="button" className="text-sm font-medium text-slate-500 hover:text-slate-700" onClick={() => { setError(""); setStep("address"); }}>
                Use a different email
              </button>
              <Button type="submit" isLoading={busy} disabled={code.length !== 6}>
                Verify
              </Button>
            </div>
          </div>
        </form>
      )}
    </Modal>
  );
}
