"use client";

// The signed-in user's own sign-in phone number: verify an admin-recorded number, add one, or change a verified
// one. Distinct from the free-text "Phone Number" contact field above it — only a number proven here can sign
// anyone in. Changing a VERIFIED number requires proof it's really them (password, or a code sent to the number
// they have now) and then a code sent to the NEW number; the old number keeps working until the new one is confirmed.
import { useEffect, useState } from "react";
import { Smartphone } from "lucide-react";
import { Button, Input } from "@tm/ui";
import PhoneInput from "@/app/_shared/sign-in/phone-input";

const API_BASE = "/tenant-api/tenant-auth";
// Compact, never-wrapping buttons for this small card.
const BTN = "!h-10 sm:!h-8 !px-3 !text-[13px] whitespace-nowrap";
const LINK = "py-2.5 sm:py-1 text-sm font-medium text-slate-500 hover:text-slate-700";

type Step = "view" | "confirm" | "enter" | "code";

export default function SignInPhoneCard({
  subdomain,
  phone,
  verified,
  suggestedPhone,
  onChanged,
}: {
  subdomain: string;
  phone: string | null;
  verified: boolean;
  /** The profile's contact phone as E.164, when it's already a valid number — offered as a one-tap way to set up
   * sign-in so people don't retype what they just saved. */
  suggestedPhone?: string | null;
  onChanged: () => void;
}) {
  const [step, setStep] = useState<Step>("view");
  const [newPhone, setNewPhone] = useState("");
  const [password, setPassword] = useState("");
  const [reauth, setReauth] = useState<{ challengeId: string; destination: string } | null>(null);
  const [reauthCode, setReauthCode] = useState("");
  const [useCodeReauth, setUseCodeReauth] = useState(true); // code is the default way to confirm
  const [challenge, setChallenge] = useState<{ id: string; destination: string } | null>(null);
  // When each pending code can be re-requested (ms epoch): the code for the new number, and the confirm-step code.
  const [resendAt, setResendAt] = useState(0);
  const [reauthResendAt, setReauthResendAt] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const q = `subdomain=${encodeURIComponent(subdomain)}`;
  // Only worth showing when the workspace actually lets people sign in with a phone number. Stays hidden until
  // we know (no flash of a card that then disappears).
  const [phoneSignInOffered, setPhoneSignInOffered] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch(`${API_BASE}/login-options?${q}`, { credentials: "include" })
      .then((res) => (res.ok ? res.json() : null))
      .then((json: { data?: { enabledAuthMethods?: string[] } } | null) => {
        const methods = json?.data?.enabledAuthMethods ?? [];
        if (!cancelled) setPhoneSignInOffered(methods.includes("phone_password") || methods.includes("phone_code"));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [q]);

  // Tick only while a countdown is running.
  useEffect(() => {
    if (Math.max(resendAt, reauthResendAt) <= Date.now()) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [resendAt, reauthResendAt]);

  async function call(path: string, body?: unknown) {
    const res = await fetch(`${API_BASE}/${path}?${q}`, {
      method: "POST",
      credentials: "include",
      // Always send a JSON body: the API rejects `content-type: application/json` with an empty body.
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
    });
    const json = (await res.json().catch(() => null)) as { data?: Record<string, string>; message?: string; retryAfterSeconds?: number } | null;
    return { res, json };
  }

  function cancel() {
    setStep("view");
    setError("");
    setNewPhone("");
    setPassword("");
    setReauth(null);
    setReauthCode("");
    setUseCodeReauth(true);
    setChallenge(null);
    setCode("");
    setResendAt(0);
    setReauthResendAt(0);
  }

  const secondsUntil = (at: number) => Math.max(0, Math.ceil((at - now) / 1000));
  const resendSeconds = secondsUntil(resendAt);
  const reauthResendSeconds = secondsUntil(reauthResendAt);

  async function sendReauthCode() {
    setBusy(true);
    setError("");
    try {
      const { res, json } = await call("phone/reauth-code");
      if (res.status === 200 && json?.data) {
        setReauth({ challengeId: json.data.challengeId, destination: json.data.destination });
        setReauthCode("");
        setNow(Date.now());
        setReauthResendAt(Date.now() + Number(json.data.resendAfterSeconds ?? 30) * 1000);
      } else {
        if (res.status === 429 && json?.retryAfterSeconds) {
          setNow(Date.now());
          setReauthResendAt(Date.now() + json.retryAfterSeconds * 1000);
        }
        setError(json?.message ?? "Couldn't send a code. Please try again.");
      }
    } catch {
      setError("Couldn't reach the service. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function start(target: string) {
    setBusy(true);
    setError("");
    try {
      const body: Record<string, string> = { phone: target };
      if (verified && target !== phone) {
        if (useCodeReauth && reauth) {
          body.reauthChallengeId = reauth.challengeId;
          body.reauthCode = reauthCode;
        } else {
          body.password = password;
        }
      }
      const { res, json } = await call("phone/start", body);
      if (res.status === 200 && json?.data) {
        setChallenge({ id: json.data.challengeId, destination: json.data.destination });
        setNow(Date.now());
        setResendAt(Date.now() + Number(json.data.resendAfterSeconds ?? 30) * 1000);
        setStep("code");
      } else {
        setError(json?.message ?? "Couldn't send a code. Please try again.");
      }
    } catch {
      setError("Couldn't reach the service. Try again.");
    } finally {
      setBusy(false);
    }
  }

  // New code to the same number. Server-side this doesn't ask to confirm identity again — that was settled when the
  // first code was sent (and a one-time code can't be reused).
  async function resend() {
    if (!challenge) return;
    setBusy(true);
    setError("");
    try {
      const { res, json } = await call("phone/resend", { challengeId: challenge.id });
      if (res.status === 200 && json?.data) {
        setChallenge({ id: json.data.challengeId, destination: json.data.destination });
        setCode("");
        setNow(Date.now());
        setResendAt(Date.now() + Number(json.data.resendAfterSeconds ?? 30) * 1000);
        setNotice("");
      } else {
        if (res.status === 429 && json?.retryAfterSeconds) {
          setNow(Date.now());
          setResendAt(Date.now() + json.retryAfterSeconds * 1000);
        }
        setError(json?.message ?? "Couldn't send a code. Please try again.");
      }
    } catch {
      setError("Couldn't reach the service. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function confirm(event: React.FormEvent) {
    event.preventDefault();
    if (!challenge) return;
    setBusy(true);
    setError("");
    try {
      const { res, json } = await call("phone/confirm", { challengeId: challenge.id, code });
      if (res.status === 200) {
        cancel();
        setNotice("Phone number verified.");
        onChanged();
      } else {
        setError(json?.message ?? "That code is invalid or has expired.");
      }
    } catch {
      setError("Couldn't reach the service. Try again.");
    } finally {
      setBusy(false);
    }
  }

  if (!phoneSignInOffered) return null;

  const status = !phone
    ? { label: "Not set up", tone: "bg-slate-100 text-slate-600" }
    : verified
      ? { label: "Verified", tone: "bg-green-50 text-green-700" }
      : { label: "Not verified", tone: "bg-amber-50 text-amber-700" };
  return (
    <div className="rounded-xl border border-border bg-slate-50/60 p-4">
      <div className="flex flex-col gap-2">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white text-slate-500 shadow-sm ring-1 ring-border">
          <Smartphone className="h-3.5 w-3.5" aria-hidden />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <p className="text-caption">Sign-in phone number</p>
            <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${status.tone}`}>{status.label}</span>
          </div>
          {phone && <p className="mt-0.5 break-all text-body-sm font-medium text-primary">{phone}</p>}
          {phone && !verified && (
            <p className="mt-0.5 text-sm text-slate-600">Verify it with a code before you can sign in with it.</p>
          )}
        </div>
      </div>
      {notice && step === "view" && (
        <p role="status" className="mt-3 text-sm text-green-700">
          {notice}
        </p>
      )}

      {error && (
        <div role="alert" className="banner-error mt-3">
          {error}
        </div>
      )}

      {step === "view" && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {phone && !verified && (
            <Button type="button" size="sm" className={BTN} isLoading={busy} onClick={() => { setNotice(""); void start(phone); }}>
              Send code
            </Button>
          )}
          {!phone && suggestedPhone && (
            <Button type="button" size="sm" className={BTN} isLoading={busy} onClick={() => { setNotice(""); void start(suggestedPhone); }}>
              Verify {suggestedPhone}
            </Button>
          )}
          <button
            type="button"
            className={
              !phone && !suggestedPhone
                ? "inline-flex h-10 sm:h-8 items-center rounded-lg bg-cta px-3 text-[13px] font-medium text-white hover:bg-cta-hover"
                : LINK
            }
            onClick={() => { setNotice(""); setStep(phone && verified ? "confirm" : "enter"); }}
          >
            {phone ? "Change number" : suggestedPhone ? "Use a different number" : "Add a number"}
          </button>
        </div>
      )}

      {step === "confirm" && (
        <form
          className="mt-3 space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (useCodeReauth && !reauth) return void sendReauthCode(); // Enter acts as the visible button
            setError("");
            setStep("enter");
          }}
        >
          <p className="text-sm text-slate-600">
            {useCodeReauth && !reauth ? (
              <>
                Confirm it&apos;s you: we&apos;ll text a code to <span className="whitespace-nowrap font-medium text-primary">{phone}</span>.
              </>
            ) : (
              "Confirm it\u2019s you before changing your verified number."
            )}
          </p>
          {!useCodeReauth ? (
            <Input label="Current password" id="reauth-password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
          ) : reauth ? (
            <Input label={`Code sent to ${reauth.destination}`} id="reauth-code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} required autoFocus value={reauthCode} onChange={(e) => setReauthCode(e.target.value.replace(/\D/g, "").slice(0, 6))} />
          ) : null}
          <div className="flex items-center gap-3">
            {useCodeReauth && !reauth ? (
              <Button type="button" size="sm" className={BTN} isLoading={busy} onClick={sendReauthCode}>
                Send code
              </Button>
            ) : (
              <Button type="submit" size="sm" className={BTN} disabled={useCodeReauth ? reauthCode.length !== 6 : !password}>
                Continue
              </Button>
            )}
            <button type="button" className={LINK} onClick={cancel}>
              Cancel
            </button>
          </div>
          {useCodeReauth && reauth && (
            <button type="button" className="block text-sm font-medium text-cta hover:text-cta-hover disabled:text-slate-400" disabled={reauthResendSeconds > 0 || busy} onClick={sendReauthCode}>
              {reauthResendSeconds > 0 ? `Resend code in ${reauthResendSeconds}s` : "Resend code"}
            </button>
          )}
          <button
            type="button"
            className="block text-sm font-medium text-cta hover:text-cta-hover"
            onClick={() => { setUseCodeReauth(!useCodeReauth); setReauth(null); setReauthCode(""); setError(""); }}
          >
            {useCodeReauth ? "Use password instead" : "Use a code instead"}
          </button>
        </form>
      )}

      {step === "enter" && (
        <form
          className="mt-3 space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!newPhone) return setError("Enter a valid phone number including the country code.");
            void start(newPhone);
          }}
        >
          <PhoneInput id="new-phone" label="New phone number" onChange={setNewPhone} autoFocus />
          <div className="flex items-center gap-3">
            <Button type="submit" size="sm" className={BTN} isLoading={busy}>
              Send code
            </Button>
            <button type="button" className={LINK} onClick={cancel}>
              Cancel
            </button>
          </div>
        </form>
      )}

      {step === "code" && challenge && (
        <form className="mt-3 space-y-4" onSubmit={confirm}>
          <p className="text-sm text-slate-600">
            Enter the 6-digit code we sent to <strong>{challenge.destination}</strong>.
          </p>
          <Input label="Code" id="phone-code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} required value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} />
          <div className="flex items-center gap-3">
            <Button type="submit" size="sm" className={BTN} isLoading={busy} disabled={code.length !== 6}>
              Verify
            </Button>
            <button type="button" className={LINK} onClick={cancel}>
              Cancel
            </button>
          </div>
          <button type="button" className="block text-sm font-medium text-cta hover:text-cta-hover disabled:text-slate-400" disabled={resendSeconds > 0 || busy} onClick={resend}>
            {resendSeconds > 0 ? `Resend code in ${resendSeconds}s` : "Resend code"}
          </button>
        </form>
      )}
    </div>
  );
}
