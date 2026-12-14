"use client";

// The one sign-in form body shared by the tenant login page and the root-domain workspace login. Renders only
// what the workspace enabled: an Email / Phone switch (when both exist), a Password / Code switch (when both
// exist for that identifier), the two-step code flow (request → enter → resend / change), and the existing
// password recovery link. `mode` picks session-cookie vs. handoff-token endpoints — the only difference between
// the two hosts. Fetches go through the same-origin /tenant-api/* proxy so the session cookie stays same-origin.
import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Input } from "@tm/ui";
import PhoneInput from "./phone-input";
import type { SignInOptions } from "./sign-in-options";

const API_BASE = "/tenant-api/tenant-auth";

type IdentifierType = "email" | "phone";
type Method = "password" | "code";

interface Challenge {
  challengeId: string;
  destination: string;
  channel: "email" | "sms" | "whatsapp";
  expiresAt: number;
  resendAt: number;
}

export interface SignInSuccess {
  mustChangePassword?: boolean;
  token?: string;
}

const CHANNEL_LABEL: Record<Challenge["channel"], string> = { email: "email", sms: "text message", whatsapp: "WhatsApp" };

export default function SignInPanel({
  subdomain,
  mode,
  options,
  onSuccess,
}: {
  /** Tenant subdomain. Empty on the root domain until the user has typed their workspace. */
  subdomain: string;
  mode: "session" | "handoff";
  options: SignInOptions;
  onSuccess: (result: SignInSuccess) => void;
}) {
  const emailAvailable = options.emailPassword || options.emailCode;
  const phoneAvailable = options.phonePassword || options.phoneCode;

  const [idType, setIdType] = useState<IdentifierType>(emailAvailable ? "email" : "phone");
  // The user's chosen method, independent of the email/phone toggle. Defaults to code.
  const [preferredMethod, setPreferredMethod] = useState<Method>("code");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState(""); // E.164, or "" while invalid
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [challenge, setChallenge] = useState<Challenge | null>(null);
  const [status, setStatus] = useState<"idle" | "loading">("idle");
  const [error, setError] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const codeRef = useRef<HTMLInputElement>(null);

  const passwordOk = idType === "email" ? options.emailPassword : options.phonePassword;
  const codeOk = idType === "email" ? options.emailCode : options.phoneCode;

  // Effective method: the preference when the selected identifier supports it, otherwise whichever one it does
  // support. Derived (not stored), so switching email/phone never overwrites the user's password/code choice.
  const method: Method =
    preferredMethod === "code" ? (codeOk || !passwordOk ? "code" : "password") : passwordOk || !codeOk ? "password" : "code";

  // Resend countdown tick — only while a code is pending.
  useEffect(() => {
    if (!challenge) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [challenge]);

  useEffect(() => {
    if (challenge) codeRef.current?.focus();
  }, [challenge]);

  const reset = useCallback(() => {
    setChallenge(null);
    setCode("");
    setError("");
  }, []);

  const identifier = idType === "email" ? email.trim() : phone;
  const q = `subdomain=${encodeURIComponent(subdomain)}`;

  async function post(path: string, body: unknown) {
    const res = await fetch(`${API_BASE}/${path}?${q}`, {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const json = (await res.json().catch(() => null)) as { data?: Record<string, unknown>; message?: string; retryAfterSeconds?: number } | null;
    return { res, json };
  }

  async function requestCode() {
    const { res, json } = await post("login-code/send", { identifierType: idType, identifier });
    if (res.status === 200 && json?.data) {
      const d = json.data as { challengeId: string; destination: string; channel: Challenge["channel"]; expiresInSeconds: number; resendAfterSeconds: number };
      const at = Date.now();
      setNow(at);
      setChallenge({
        challengeId: d.challengeId,
        destination: d.destination,
        channel: d.channel,
        expiresAt: at + d.expiresInSeconds * 1000,
        resendAt: at + d.resendAfterSeconds * 1000,
      });
      setCode("");
      return;
    }
    if (res.status === 429 && json?.retryAfterSeconds && challenge) {
      setChallenge({ ...challenge, resendAt: Date.now() + json.retryAfterSeconds * 1000 });
    }
    setError(
      json?.message ??
        (res.status === 503
          ? "We can't send verification codes right now. Please sign in with your password or try again later."
          : "Couldn't send a code. Please try again."),
    );
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!subdomain) {
      setError("Enter your workspace first.");
      return;
    }
    if (idType === "phone" && !phone) {
      setError("Enter a valid phone number including the country code.");
      return;
    }
    setStatus("loading");
    setError("");
    try {
      if (challenge) {
        const { res, json } = await post(mode === "session" ? "login-code/verify" : "login-code/verify-handoff", {
          challengeId: challenge.challengeId,
          code,
        });
        if (res.status === 200) return onSuccess((json?.data ?? {}) as SignInSuccess);
        setError(json?.message ?? "That code is invalid or has expired.");
      } else if (method === "code") {
        await requestCode();
      } else {
        const { res, json } = await post(mode === "session" ? "login" : "login-handoff", {
          ...(idType === "email" ? { email: identifier } : { phone: identifier }),
          password,
        });
        if (res.status === 200) return onSuccess((json?.data ?? {}) as SignInSuccess);
        setError(
          json?.message ??
            (idType === "email" ? "Invalid email or password." : "Invalid phone number or password."),
        );
      }
    } catch {
      setError("Couldn't reach the login service. Try again.");
    } finally {
      setStatus("idle");
    }
  }

  async function handleResend() {
    setStatus("loading");
    setError("");
    try {
      await requestCode();
    } catch {
      setError("Couldn't reach the login service. Try again.");
    } finally {
      setStatus("idle");
    }
  }

  const secondsToResend = challenge ? Math.max(0, Math.ceil((challenge.resendAt - now) / 1000)) : 0;
  const expired = challenge ? now >= challenge.expiresAt : false;

  // ---- step 2: enter the code ----
  if (challenge) {
    return (
      <form className="mt-6 space-y-5" onSubmit={handleSubmit}>
        {error && (
          <div role="alert" className="banner-error">
            {error}
          </div>
        )}
        <p className="text-sm text-slate-600" aria-live="polite">
          We sent a 6-digit code by {CHANNEL_LABEL[challenge.channel]} to <strong>{challenge.destination}</strong>.
          {expired && " It has expired — request a new one."}
        </p>
        <Input
          ref={codeRef}
          label="Code"
          id="code"
          name="code"
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="[0-9]{6}"
          maxLength={6}
          required
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
        />
        <Button type="submit" className="w-full" isLoading={status === "loading"} disabled={code.length !== 6 || expired}>
          Verify and sign in
        </Button>
        <div className="flex items-center justify-between text-sm">
          <button
            type="button"
            className="font-medium text-cta hover:text-cta-hover disabled:cursor-not-allowed disabled:text-disabled"
            disabled={secondsToResend > 0 || status === "loading"}
            onClick={handleResend}
          >
            {secondsToResend > 0 ? `Resend code in ${secondsToResend}s` : "Resend code"}
          </button>
          <button type="button" className="font-medium text-cta hover:text-cta-hover" onClick={reset}>
            Change {idType === "email" ? "email" : "number"}
          </button>
        </div>
      </form>
    );
  }

  // ---- step 1: identify + password / request code ----
  const showIdSwitch = emailAvailable && phoneAvailable;
  const showMethodSwitch = passwordOk && codeOk;

  return (
    <form className="mt-6 space-y-5" onSubmit={handleSubmit}>
      {error && (
        <div role="alert" className="banner-error">
          {error}
        </div>
      )}

      {showIdSwitch && (
        <div role="group" aria-label="Sign in with" className="flex rounded-lg border border-border p-1">
          {(["email", "phone"] as const).map((type) => (
            <button
              key={type}
              type="button"
              aria-pressed={idType === type}
              onClick={() => {
                setIdType(type);
                setError("");
              }}
              className={`flex-1 rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
                idType === type ? "bg-primary text-white" : "text-slate-600 hover:text-primary"
              }`}
            >
              {type === "email" ? "Email" : "Phone number"}
            </button>
          ))}
        </div>
      )}

      {idType === "email" ? (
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
      ) : (
        <PhoneInput id="phone" label="Phone number" onChange={setPhone} />
      )}

      {method === "password" && passwordOk && (
        <div>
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
          <a
            href={idType === "phone" ? "/forgot-password?by=phone" : "/forgot-password"}
            className="mt-1.5 inline-block text-sm font-medium text-cta hover:text-cta-hover"
          >
            Forgot password?
          </a>
        </div>
      )}

      {method === "code" && codeOk && (
        <p className="text-sm text-slate-600">
          We&apos;ll send a 6-digit code to your {idType === "email" ? "email address" : "phone number"}.
        </p>
      )}

      <Button type="submit" className="w-full" isLoading={status === "loading"}>
        {method === "code" ? "Send code" : "Log in"}
      </Button>

      {showMethodSwitch && (
        <button
          type="button"
          className="w-full text-center text-sm font-medium text-cta hover:text-cta-hover"
          onClick={() => {
            setPreferredMethod(method === "password" ? "code" : "password");
            setError("");
          }}
        >
          {method === "password" ? "Sign in with a verification code instead" : "Sign in with a password instead"}
        </button>
      )}
    </form>
  );
}
