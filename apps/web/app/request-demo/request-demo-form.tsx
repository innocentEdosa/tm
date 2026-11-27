"use client";

// Client Component — the /request-demo page's form + "Live support" button. Posts through
// next.config.ts's /public-api/* rewrite (same reasoning as root-login-form.tsx's /tenant-api/*
// calls, even though no cookie is involved here — just avoids depending on apps/api's CORS config).
//
// "Live support" opens Crisp (chosen 2026-11-12) via NEXT_PUBLIC_CRISP_WEBSITE_ID. Unset — which it
// is until a real Crisp account exists — shows an inline note instead of a broken/blank widget.
import { useState } from "react";
import { Button, Input } from "@tm/ui";

const API_BASE = "/public-api";
const CRISP_WEBSITE_ID = process.env.NEXT_PUBLIC_CRISP_WEBSITE_ID;

type Status = "idle" | "loading" | "success" | "error";

declare global {
  interface Window {
    $crisp?: unknown[];
    CRISP_WEBSITE_ID?: string;
  }
}

function openLiveChat() {
  if (!CRISP_WEBSITE_ID) return;
  if (!window.$crisp) {
    window.$crisp = [];
    window.CRISP_WEBSITE_ID = CRISP_WEBSITE_ID;
    const script = document.createElement("script");
    script.src = "https://client.crisp.chat/l.js";
    script.async = true;
    document.head.appendChild(script);
  }
  window.$crisp.push(["do", "chat:open"]);
}

export default function RequestDemoForm() {
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [companyName, setCompanyName] = useState("");
  const [workEmail, setWorkEmail] = useState("");
  const [country, setCountry] = useState("");
  const [phone, setPhone] = useState("");
  const [message, setMessage] = useState("");
  const [status, setStatus] = useState<Status>("idle");
  const [errorMessage, setErrorMessage] = useState("");
  const [liveChatNotice, setLiveChatNotice] = useState(false);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setStatus("loading");
    setErrorMessage("");

    try {
      const res = await fetch(`${API_BASE}/demo-requests`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          fullName: `${firstName} ${lastName}`.trim(),
          workEmail,
          companyName,
          country,
          phone,
          message,
        }),
      });

      if (res.status === 201) {
        setStatus("success");
        return;
      }

      const json = (await res.json().catch(() => null)) as { message?: string } | null;
      setErrorMessage(json?.message ?? "Something went wrong. Please try again.");
      setStatus("error");
    } catch {
      setErrorMessage("Couldn't reach the server. Please try again.");
      setStatus("error");
    }
  }

  function handleLiveSupportClick() {
    if (!CRISP_WEBSITE_ID) {
      setLiveChatNotice(true);
      return;
    }
    setLiveChatNotice(false);
    openLiveChat();
  }

  if (status === "success") {
    return (
      <div className="surface-card text-center">
        <p className="text-h2">Thanks — we&apos;ve got it.</p>
        <p className="mt-2 text-body">
          Someone from our team will reach out to {workEmail || "your work email"} shortly to
          schedule your demo.
        </p>
      </div>
    );
  }

  return (
    <div className="surface-card">
      <form className="space-y-5" onSubmit={handleSubmit}>
        {status === "error" && (
          <div role="alert" className="banner-error">
            {errorMessage}
          </div>
        )}

        <div>
          <span className="field-label">
            Your name<span className="field-required"> *</span>
          </span>
          <div className="grid grid-cols-2 gap-3">
            <Input
              aria-label="First name"
              placeholder="First name"
              autoComplete="given-name"
              required
              value={firstName}
              onChange={(e) => setFirstName(e.target.value)}
            />
            <Input
              aria-label="Last name"
              placeholder="Last name"
              autoComplete="family-name"
              required
              value={lastName}
              onChange={(e) => setLastName(e.target.value)}
            />
          </div>
        </div>

        <Input
          label="Company name"
          id="demo-company"
          autoComplete="organization"
          required
          value={companyName}
          onChange={(e) => setCompanyName(e.target.value)}
        />

        <Input
          label="Work email"
          id="demo-work-email"
          type="email"
          autoComplete="email"
          placeholder="name@company.com"
          required
          value={workEmail}
          onChange={(e) => setWorkEmail(e.target.value)}
        />

        <Input
          label="Country or region"
          id="demo-country"
          autoComplete="country-name"
          value={country}
          onChange={(e) => setCountry(e.target.value)}
        />

        <Input
          label="Phone number"
          id="demo-phone"
          type="tel"
          autoComplete="tel"
          hint="Optional"
          placeholder="+1 (123) 456-7890"
          value={phone}
          onChange={(e) => setPhone(e.target.value)}
        />

        <div>
          <label htmlFor="demo-message" className="field-label">
            Provide more information
          </label>
          <p className="field-hint">Optional</p>
          <textarea
            id="demo-message"
            rows={3}
            className="field-input"
            placeholder="How is your team planning to use GlacierHCM?"
            value={message}
            onChange={(e) => setMessage(e.target.value)}
          />
        </div>

        <p className="text-caption">
          We use the information you provide to contact you about our products and services. You
          can opt out of these communications at any time.
        </p>

        {liveChatNotice && (
          <p role="status" className="banner-info">
            Live chat isn&apos;t set up yet — send this form instead and we&apos;ll get back to you.
          </p>
        )}

        <div className="flex flex-col gap-3 sm:flex-row">
          <Button type="submit" className="flex-1" isLoading={status === "loading"}>
            Book a demo
          </Button>
          <Button type="button" variant="outline" className="flex-1" onClick={handleLiveSupportClick}>
            Live support
          </Button>
        </div>
      </form>
    </div>
  );
}
