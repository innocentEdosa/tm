"use client";

// Password recovery for phone accounts: request a code at the verified number, then enter it with a new
// password. Mirrors the email flow's no-enumeration behaviour — a well-formed request always advances to the
// code step, whether or not the number belongs to an account.
import { useState } from "react";
import { Button, Input } from "@tm/ui";
import PhoneInput from "@/app/_shared/sign-in/phone-input";

const API_BASE = "/tenant-api/tenant-auth";

export default function PhoneResetFlow({ subdomain }: { subdomain: string }) {
  const [phone, setPhone] = useState("");
  const [challenge, setChallenge] = useState<{ id: string; destination: string } | null>(null);
  const [code, setCode] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [status, setStatus] = useState<"idle" | "loading" | "done">("idle");
  const [error, setError] = useState("");
  const q = `subdomain=${encodeURIComponent(subdomain)}`;

  async function send(event: React.FormEvent) {
    event.preventDefault();
    if (!phone) return setError("Enter a valid phone number including the country code.");
    setStatus("loading");
    setError("");
    try {
      const res = await fetch(`${API_BASE}/forgot-password?${q}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ phone }),
      });
      const json = (await res.json().catch(() => null)) as { data?: { challengeId: string; destination: string }; message?: string } | null;
      if (res.status === 200 && json?.data) setChallenge({ id: json.data.challengeId, destination: json.data.destination });
      else setError(json?.message ?? "Couldn't send a code. Please try again.");
    } catch {
      setError("Couldn't reach the service. Try again.");
    } finally {
      setStatus("idle");
    }
  }

  async function reset(event: React.FormEvent) {
    event.preventDefault();
    if (!challenge) return;
    if (newPassword !== confirmPassword) return setError("Passwords don't match.");
    setStatus("loading");
    setError("");
    try {
      const res = await fetch(`${API_BASE}/reset-password-code?${q}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ challengeId: challenge.id, code, newPassword }),
      });
      const json = (await res.json().catch(() => null)) as { message?: string } | null;
      if (res.status === 200) return setStatus("done");
      setError(json?.message ?? "That code is invalid or has expired.");
      setStatus("idle");
    } catch {
      setError("Couldn't reach the service. Try again.");
      setStatus("idle");
    }
  }

  if (status === "done") {
    return (
      <main className="mx-auto flex min-h-screen max-w-sm flex-col justify-center px-6 py-12 text-center">
        <div className="banner-success">Your password has been reset. You can now sign in.</div>
        <a href="/tenant" className="mt-6 text-sm font-medium text-cta hover:text-cta-hover">
          Back to login
        </a>
      </main>
    );
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-sm flex-col justify-center px-6 py-12">
      <h1 className="text-2xl font-bold tracking-tight text-primary">Reset your password</h1>
      <p className="mt-1 text-sm text-slate-600">
        {challenge
          ? `Enter the 6-digit code we sent to ${challenge.destination} and choose a new password.`
          : "Enter your phone number and we'll send you a code."}
      </p>
      {error && (
        <div role="alert" className="banner-error mt-4">
          {error}
        </div>
      )}
      {challenge ? (
        <form className="mt-6 space-y-5" onSubmit={reset}>
          <Input label="Code" id="code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} required value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} />
          <Input label="New password" id="new-password" type="password" autoComplete="new-password" required value={newPassword} onChange={(e) => setNewPassword(e.target.value)} />
          <Input label="Confirm password" id="confirm-password" type="password" autoComplete="new-password" required value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} />
          <Button type="submit" className="w-full" isLoading={status === "loading"} disabled={code.length !== 6}>
            Reset password
          </Button>
        </form>
      ) : (
        <form className="mt-6 space-y-5" onSubmit={send}>
          <PhoneInput id="phone" label="Phone number" onChange={setPhone} />
          <Button type="submit" className="w-full" isLoading={status === "loading"}>
            Send code
          </Button>
        </form>
      )}
      <a href="/tenant" className="mt-6 text-center text-sm font-medium text-cta hover:text-cta-hover">
        Back to login
      </a>
    </main>
  );
}
