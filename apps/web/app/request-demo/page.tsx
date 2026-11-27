import Link from "next/link";
import { Check } from "lucide-react";
import RequestDemoForm from "./request-demo-form";

// Root-domain-only marketing page (not reachable from a tenant subdomain — "Request a demo" only
// ever appears on the homepage's own CTA, app/page.tsx). Reference screenshot this was built from
// (GoodWriter's demo-request page) included a "Part of Y Combinator S25" eyebrow badge and an
// awards/stars row ("Top 5 App 2025", "11,000+ stars") — both dropped here since neither is true for
// GlacierHCM; this keeps only the checklist-of-what-the-demo-covers structure, with real copy.
const DEMO_HIGHLIGHTS = [
  "A walkthrough of the dashboard tailored to how your team actually works.",
  "A look at AI-assisted course creation, assessments, and skill tracking.",
  "An interactive Q&A with someone on our team about your specific setup.",
  "Help figuring out which workspace configuration fits your organization.",
];

export default function RequestDemoPage() {
  return (
    <main className="flex min-h-screen flex-col bg-white">
      <header className="border-b border-border">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-6 py-4">
          <Link href="/" className="flex items-center gap-2">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary text-sm font-bold text-white">
              G
            </span>
            <span className="font-heading text-lg font-bold text-primary">GlacierHCM</span>
          </Link>
          <Link href="/login" className="btn btn-primary btn-md">
            Log in
          </Link>
        </div>
      </header>

      <section className="flex-1 px-6 py-16">
        <div className="mx-auto grid max-w-6xl gap-12 lg:grid-cols-2 lg:items-start">
          <div>
            <h1 className="font-heading text-4xl font-bold leading-tight tracking-tight text-primary text-balance md:text-5xl">
              See what GlacierHCM can do for your team
            </h1>
            <p className="mt-5 max-w-md text-body-lg">
              Schedule a tour of the platform. Tell us a bit about your team and we&apos;ll be in
              touch shortly to set up a walkthrough built around your use case.
            </p>

            <ul className="mt-8 space-y-4">
              {DEMO_HIGHLIGHTS.map((item) => (
                <li key={item} className="flex items-start gap-3">
                  <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-cta/10 text-cta">
                    <Check className="h-3.5 w-3.5" />
                  </span>
                  <span className="text-body">{item}</span>
                </li>
              ))}
            </ul>
          </div>

          <RequestDemoForm />
        </div>
      </section>
    </main>
  );
}
