import Link from "next/link";
import {
  Sparkles,
  BookOpen,
  ListChecks,
  Video,
  Store,
  ShieldCheck,
  Building2,
  Target,
  TrendingUp,
  MessageCircle,
  History,
  Route,
  BarChart3,
  Award,
  LayoutGrid,
  GraduationCap,
  Settings2,
  ChevronRight,
  Play,
  Volume2,
} from "lucide-react";

// Root-domain homepage (middleware.ts never rewrites this host — see its "Root domain" branch).
// The login form that used to live here moved to /login (shared with every tenant subdomain) so
// this route can be the actual marketing page the middleware's own comment always called it.
// Copy below describes only what the product genuinely does today (dashboard nav gating in
// (dashboard-shell)/layout.tsx is the source of truth for what's live vs. "Soon").

const aiFeatures = [
  {
    icon: Sparkles,
    title: "AI Course Wizard",
    body: "Describe what your team needs to learn and walk through a short, structured wizard to a ready-to-edit course — no blank page to start from.",
  },
  {
    icon: MessageCircle,
    title: "Workspace Assistant",
    body: "An assistant available from every screen in the app — ask it to draft content, look up a learner's progress, or explain what a report is showing.",
  },
  {
    icon: History,
    title: "AI Activity Log",
    body: "Every AI-assisted action is kept in a personal activity history, so what the assistant did and proposed is never a black box.",
  },
];

const platformFeatures = [
  {
    icon: ListChecks,
    title: "Assessment Builder",
    body: "Build quizzes and scored assessments with a question bank purpose-built for how your team actually gets evaluated.",
  },
  {
    icon: LayoutGrid,
    title: "Native Interactive & Scenario Courses",
    body: "Branching scenarios and interactive lessons play natively in the browser — no separate SCORM packaging step to maintain.",
  },
  {
    icon: BookOpen,
    title: "SCORM Support",
    body: "Bring existing SCORM packages into the workspace and track their progress the same way as any native course.",
  },
  {
    icon: Video,
    title: "Video Lessons",
    body: "Record a screen capture or webcam video straight from the course editor and publish it as a lesson in minutes.",
  },
  {
    icon: Store,
    title: "Resource Library",
    body: "Pull ready-made courses from the shared marketplace into your workspace instead of building every lesson from scratch.",
  },
  {
    icon: ShieldCheck,
    title: "Roles & Permissions",
    body: "Granular, per-module permissions — Members, Departments, and Roles are managed independently, not bundled into one admin switch.",
  },
  {
    icon: Building2,
    title: "Departments & Bulk Import",
    body: "Organize people into departments and bring a whole team in at once from a spreadsheet, processed in the background.",
  },
  {
    icon: Target,
    title: "Business Objectives & Training Needs",
    body: "Training Requests and Needs Analyses tie back to the business objectives they're meant to support, not just a course catalog.",
  },
  {
    icon: TrendingUp,
    title: "Personal Learning Analytics",
    body: "Every learner sees their own completion, assessment performance, and subject mastery under their Skill Profile.",
  },
];

const roleCards = [
  {
    title: "Super Admins",
    body: "Provision tenant workspaces, manage platform-wide settings, and oversee every organization from one console.",
  },
  {
    title: "HR Admins",
    body: "Configure authentication, roles, departments, and forms — and author the courses and assessments the org runs on.",
  },
  {
    title: "Managers",
    body: "Review and approve Training Requests, see department-scoped progress, and keep their team's plan on track.",
  },
  {
    title: "Learners",
    body: "A My Learning space for assigned courses and assessments, plus a Skill Profile that tracks progress over time.",
  },
];

// Placeholder imagery (placehold.co) — swap each `image` for a real photo/screenshot URL once
// supplied; everything else in this card (title/body) stays the same.
const audienceSegments = [
  {
    image: "https://placehold.co/800x600/e2e8f0/475569?text=Photo+placeholder",
    title: "Growing teams",
    body: "New hires get a structured path from day one, and the courses, quizzes, and departments you set up today keep working as headcount doubles — no re-platforming required.",
  },
  {
    image: "https://placehold.co/800x600/e2e8f0/475569?text=Photo+placeholder",
    title: "Multi-department organizations",
    body: "Give Engineering, Sales, and Operations their own scoped roles and permissions, bring everyone in at once with bulk import, and keep the whole org visible from a single console.",
  },
  {
    image: "https://placehold.co/800x600/e2e8f0/475569?text=Photo+placeholder",
    title: "HR & compliance-led teams",
    body: "Run Training Needs Analyses and Business Objectives side by side with your course catalog, so every assignment ties back to a real outcome leadership is already tracking.",
  },
];

const roadmapItems = [
  { icon: Route, title: "Learning Paths", body: "Sequence multiple courses into one guided track." },
  { icon: Award, title: "Learning Goals", body: "Let learners set and track their own personal goals." },
  { icon: History, title: "Learning History", body: "A full archive of everything a learner has ever completed." },
  { icon: BarChart3, title: "Reports & Insights", body: "Org-wide reporting beyond today's personal analytics." },
  { icon: GraduationCap, title: "Annual Learning Plan", body: "Roll Business Objectives up into a yearly org-wide plan." },
  { icon: Settings2, title: "SSO Sign-in", body: "Microsoft, Google Workspace, and Zoho are configurable today — sign-in itself is next." },
];

export default function Home() {
  return (
    <main className="flex min-h-screen flex-col bg-white">
      {/* ─── Header ─── */}
      <header className="sticky top-0 z-30 border-b border-border bg-white/90 backdrop-blur">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-6 py-4">
          <span className="font-heading text-lg font-bold text-primary">GlacierHCM</span>
          <nav className="hidden items-center gap-8 md:flex">
            <a href="#features" className="text-sm font-medium text-secondary hover:text-primary">
              Platform
            </a>
            <a href="#roles" className="text-sm font-medium text-secondary hover:text-primary">
              Built for every role
            </a>
            <a href="#roadmap" className="text-sm font-medium text-secondary hover:text-primary">
              Roadmap
            </a>
          </nav>
          <Link href="/login" className="btn btn-primary btn-md">
            Log in
          </Link>
        </div>
      </header>

      {/* ─── Hero ─── */}
      <section className="relative flex min-h-[90vh] items-center overflow-hidden bg-primary px-6 py-20 text-white">
        <div className="pointer-events-none absolute -top-24 right-0 h-72 w-72 rounded-full bg-cta/30 blur-3xl" />
        <div className="pointer-events-none absolute bottom-0 left-8 h-56 w-56 rounded-full bg-white/10 blur-3xl" />
        <div className="relative mx-auto grid w-full max-w-6xl gap-12 lg:grid-cols-2 lg:items-center">
          <div>
            <h1 className="font-heading text-4xl font-bold leading-tight tracking-tight text-balance md:text-5xl">
              Learning and development, run like it matters to the business.
            </h1>
            <p className="mt-5 max-w-lg text-base text-slate-300">
              Build courses with AI, track real skill growth, and tie every training decision back to
              the goals your organization actually cares about — all from one workspace.
            </p>
            <div className="mt-8 flex flex-wrap items-center gap-4">
              <Link href="/login" className="btn btn-primary btn-lg">
                Log in
              </Link>
              <Link href="/request-demo" className="btn btn-lg border-2 border-white bg-transparent text-white hover:bg-white/10">
                Request a demo
              </Link>
            </div>
          </div>

          {/* Decorative product preview — not a screenshot, just a stylized stand-in for the real
              dashboard shell (nav labels match (dashboard-shell)/layout.tsx's actual sidebar). */}
          <div aria-hidden="true" className="relative">
            <div className="rounded-xl border border-white/10 bg-white p-4 shadow-card-lg">
              <div className="flex items-center gap-1.5 pb-3">
                <span className="h-2.5 w-2.5 rounded-full bg-red-400" />
                <span className="h-2.5 w-2.5 rounded-full bg-amber-400" />
                <span className="h-2.5 w-2.5 rounded-full bg-green-400" />
              </div>
              <div className="flex gap-4">
                <div className="flex w-32 shrink-0 flex-col gap-1.5 rounded-lg bg-surface p-2">
                  {["Dashboard", "My Learning", "Strategy", "Studio", "Skill Profile"].map((label, i) => (
                    <div
                      key={label}
                      className={`rounded-md px-2 py-1.5 text-[11px] font-medium ${
                        i === 0 ? "bg-primary text-white" : "text-secondary"
                      }`}
                    >
                      {label}
                    </div>
                  ))}
                </div>
                <div className="flex-1 space-y-3">
                  <div className="grid grid-cols-3 gap-2">
                    {[
                      ["Courses", "42"],
                      ["Learners", "318"],
                      ["Completion", "87%"],
                    ].map(([label, value]) => (
                      <div key={label} className="rounded-lg border border-border p-2.5">
                        <div className="text-[10px] text-muted">{label}</div>
                        <div className="text-sm font-bold text-primary">{value}</div>
                      </div>
                    ))}
                  </div>
                  <div className="rounded-lg border border-border p-3">
                    <div className="mb-2 text-[11px] font-semibold text-primary">Recent course activity</div>
                    <div className="space-y-1.5">
                      {[70, 45, 90].map((pct, i) => (
                        <div key={i} className="h-1.5 w-full rounded-full bg-surface">
                          <div className="h-1.5 rounded-full bg-cta" style={{ width: `${pct}%` }} />
                        </div>
                      ))}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 rounded-lg border border-cta/30 bg-cta/5 p-2.5">
                    <Sparkles className="h-3.5 w-3.5 shrink-0 text-cta" />
                    <span className="text-[11px] font-medium text-cta">
                      &ldquo;Generate a course about onboarding&rdquo;
                    </span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* ─── Any team. Any department. Any goal. ─── */}
      <section className="relative overflow-hidden bg-[#EEF2FF] px-6 py-20">
        <div className="pointer-events-none absolute -top-16 -left-24 h-72 w-72 rounded-full bg-indigo-200/40 blur-3xl" />
        <div className="pointer-events-none absolute -top-10 -right-24 h-72 w-72 rounded-full bg-indigo-200/40 blur-3xl" />
        <div className="relative mx-auto max-w-6xl">
          <div className="mx-auto max-w-4xl text-center">
            <span className="mx-auto inline-flex items-center gap-1.5 rounded-full bg-primary/5 px-4 py-1.5 text-sm font-semibold text-primary">
              <Sparkles className="h-3.5 w-3.5" />
              Why GlacierHCM?
            </span>
            <h2 className="mt-4 font-heading text-4xl font-bold leading-tight tracking-tight text-primary md:whitespace-nowrap md:text-5xl">
              Any team. Any department.{" "}
              <span className="relative inline-block text-cta">
                Any goal.
                <svg
                  viewBox="0 0 130 12"
                  preserveAspectRatio="none"
                  aria-hidden="true"
                  className="absolute -bottom-2 left-0 h-2.5 w-full text-cta/70"
                >
                  <path
                    d="M2,8 C25,2 45,2 65,5 C85,8 105,9 128,4"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="3"
                    strokeLinecap="round"
                  />
                </svg>
              </span>
            </h2>
            <p className="mt-3 text-body-lg">
              Make GlacierHCM the learning platform that grows with your organization.
            </p>
          </div>
          <div className="mt-12 grid gap-10 md:grid-cols-3">
            {audienceSegments.map(({ image, title, body }) => (
              <div key={title}>
                {/* eslint-disable-next-line @next/next/no-img-element -- placeholder source today, swapped for a real photo/screenshot URL later */}
                <img
                  src={image}
                  alt={title}
                  className="aspect-[4/3] w-full rounded-xl border border-border object-cover"
                />
                <h3 className="mt-5 text-h2">{title}</h3>
                <p className="mt-2 text-body">{body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ─── Built-in AI ─── */}
      <section id="features" className="px-6 py-20">
        <div className="mx-auto max-w-6xl">
          <div className="mx-auto max-w-2xl text-center">
            <h2 className="text-display">Create faster with AI built in.</h2>
            <p className="mt-3 text-body-lg">
              AI isn&apos;t a bolt-on chatbot — it&apos;s woven into how courses get built and how
              questions get answered.
            </p>
          </div>
          <div className="mt-12 grid gap-6 md:grid-cols-3">
            {aiFeatures.map(({ icon: Icon, title, body }) => (
              <div key={title} className="surface-card">
                <span className="flex h-10 w-10 items-center justify-center rounded-lg bg-cta/10 text-cta">
                  <Icon className="h-5 w-5" />
                </span>
                <h3 className="mt-4 text-h2">{title}</h3>
                <p className="mt-2 text-body">{body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ─── Platform feature grid ─── */}
      <section className="bg-surface px-6 py-20">
        <div className="mx-auto max-w-6xl">
          <div className="mx-auto max-w-2xl text-center">
            <h2 className="text-display">Everything a training program needs.</h2>
            <p className="mt-3 text-body-lg">
              One workspace instead of a patchwork of tools — content, assessments, people, and
              strategy all live in the same place.
            </p>
          </div>
          <div className="mt-12 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {platformFeatures.map(({ icon: Icon, title, body }) => (
              <div key={title} className="rounded-lg border border-border bg-white p-6">
                <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary/5 text-primary">
                  <Icon className="h-4.5 w-4.5" />
                </span>
                <h3 className="mt-3 text-h3">{title}</h3>
                <p className="mt-1.5 text-body-sm">{body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ─── Built for every role ─── */}
      <section id="roles" className="px-6 py-20">
        <div className="mx-auto max-w-6xl">
          <div className="mx-auto max-w-2xl text-center">
            <h2 className="text-display">Built for every role in the workspace.</h2>
            <p className="mt-3 text-body-lg">
              Role-based dashboards and permissions mean everyone sees exactly what their job needs —
              nothing more, nothing less.
            </p>
          </div>
          <div className="mt-12 grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
            {roleCards.map(({ title, body }) => (
              <div key={title} className="rounded-lg border border-border bg-white p-6">
                <h3 className="text-h2">{title}</h3>
                <p className="mt-2 text-body-sm">{body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ─── Roadmap ─── */}
      <section id="roadmap" className="bg-surface px-6 py-20">
        <div className="mx-auto max-w-6xl">
          <div className="mx-auto max-w-2xl text-center">
            <h2 className="text-display">On the roadmap.</h2>
            <p className="mt-3 text-body-lg">
              Built in the open — here&apos;s what&apos;s already staged in the product and coming
              next.
            </p>
          </div>
          <div className="mt-12 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {roadmapItems.map(({ icon: Icon, title, body }) => (
              <div key={title} className="rounded-lg border border-border bg-white p-5">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-slate-100 text-secondary">
                    <Icon className="h-4.5 w-4.5" />
                  </span>
                  <span className="badge badge-neutral">Coming soon</span>
                </div>
                <h3 className="mt-3 text-h3">{title}</h3>
                <p className="mt-1.5 text-body-sm">{body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ─── A platform team behind every workspace ─── */}
      <section className="relative overflow-hidden bg-[#F7F3EA] py-20">
        <div className="mx-auto grid max-w-6xl items-center gap-10 px-6 lg:grid-cols-2 lg:gap-0 lg:px-0">
          <div className="relative z-10 lg:pl-6">
            <h2 className="font-heading text-4xl font-bold leading-tight tracking-tight text-primary md:text-5xl">
              A platform team that champions your organization&apos;s growth
            </h2>
            <p className="mt-5 max-w-md text-body-lg">
              With dedicated onboarding, hands-on workspace setup, and ongoing guidance, we&apos;re with
              your team every step of the way.
            </p>
            <a
              href="#roadmap"
              className="mt-6 inline-flex items-center gap-1 text-sm font-semibold text-primary underline hover:text-cta"
            >
              Learn more <ChevronRight className="h-4 w-4" />
            </a>
          </div>

          {/* Placeholder imagery (placehold.co) — swap for a real photo URL once supplied. The
              wavy left edge is an inline SVG clip-path, approximating the reference's organic
              divider between the text panel and the photo. */}
          <div className="relative mt-4 h-[320px] lg:mt-0 lg:h-[460px]">
            <svg width="0" height="0" aria-hidden="true">
              <defs>
                <clipPath id="support-photo-wave" clipPathUnits="objectBoundingBox">
                  <path d="M0.22,0 C0.05,0.08 0.05,0.22 0.2,0.3 C0.35,0.38 0.32,0.52 0.14,0.58 C0,0.63 0,0.78 0.16,0.85 C0.27,0.9 0.24,0.95 0.32,1 L1,1 L1,0 Z" />
                </clipPath>
              </defs>
            </svg>
            {/* eslint-disable-next-line @next/next/no-img-element -- placeholder source today, swapped for a real photo URL later */}
            <img
              src="https://placehold.co/1200x800/e2e8f0/475569?text=Photo+placeholder"
              alt="GlacierHCM support team"
              className="h-full w-full object-cover"
              style={{ clipPath: "url(#support-photo-wave)" }}
            />
          </div>
        </div>
      </section>

      {/* ─── Product walkthrough ───
          Reference screenshot for this section was a customer-story layout (named company, a
          "300+ platforms evaluated" stat, a quote-style video). GlacierHCM has no real customer
          story to tell yet, so rather than invent one, this reuses the same visual shape — centered
          mark, bold headline, subhead, bordered video thumbnail with play/sound controls — for an
          honest "see the product" section instead. */}
      <section className="px-6 py-20">
        <div className="mx-auto max-w-3xl text-center">
          <span className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-primary text-xl font-bold text-white">
            G
          </span>
          <h2 className="mt-6 font-heading text-4xl font-bold leading-tight tracking-tight text-primary md:text-5xl">
            See GlacierHCM in action
          </h2>
          <p className="mx-auto mt-5 max-w-2xl text-body-lg">
            A quick walkthrough of how teams build courses with AI, keep every role organized, and
            tie training back to the goals the business is actually tracking.
          </p>
        </div>

        {/* Placeholder imagery (placehold.co) — swap for a real video poster/embed once supplied. */}
        <div className="relative mx-auto mt-10 max-w-4xl overflow-hidden rounded-2xl border-4 border-cta">
          {/* eslint-disable-next-line @next/next/no-img-element -- placeholder source today, swapped for a real video poster later */}
          <img
            src="https://placehold.co/1600x900/0f172a/94a3b8?text=Video+placeholder"
            alt="GlacierHCM product walkthrough preview"
            className="aspect-video w-full object-cover"
          />
          <button
            type="button"
            aria-label="Play video"
            className="absolute inset-0 flex items-center justify-center cursor-pointer"
          >
            <span className="flex h-16 w-16 items-center justify-center rounded-full bg-white/90 text-primary shadow-card-lg">
              <Play className="h-6 w-6 translate-x-0.5" fill="currentColor" />
            </span>
          </button>
          <span className="absolute top-4 right-4 flex h-9 w-9 items-center justify-center rounded-full bg-black/40 text-white">
            <Volume2 className="h-4 w-4" />
          </span>
        </div>
      </section>

      {/* ─── Final CTA ─── */}
      <section className="bg-primary px-6 py-16 text-center text-white">
        <h2 className="font-heading text-2xl font-bold tracking-tight md:text-3xl">
          Your workspace is already set up.
        </h2>
        <p className="mx-auto mt-3 max-w-md text-sm text-slate-300">
          Sign in to pick up where your team left off.
        </p>
        <Link href="/login" className="btn btn-primary btn-lg mt-6 inline-flex">
          Log in
        </Link>
      </section>

      {/* ─── Footer ───
          Reference screenshot was TalentLMS's full mega-footer: 4-5 link columns (Solutions, Course
          Solutions, Industries, Resources, Company, Trust & Legal), social icons, and GDPR/ISO
          compliance badges. None of that exists for GlacierHCM yet — there's no blog/pricing/about/
          privacy-policy page, no public social presence, and no verified compliance certification to
          claim — so rather than link to pages that 404 or assert compliance we can't back up, this
          keeps the same dark, columned shape with only what's real today: the brand, and the three
          in-page anchors already in the header nav. */}
      <footer className="bg-primary text-white">
        <div className="mx-auto max-w-6xl px-6 py-16">
          <div className="grid gap-12 sm:grid-cols-[2fr_1fr]">
            <div>
              <div className="flex items-center gap-2">
                <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-white text-sm font-bold text-primary">
                  G
                </span>
                <span className="font-heading text-lg font-bold">GlacierHCM</span>
              </div>
              <p className="mt-4 max-w-sm text-sm text-slate-300">
                Training, assessments, and skills — aligned to business outcomes.
              </p>
            </div>

            <div>
              <h3 className="text-xs font-semibold tracking-wide text-slate-400 uppercase">Platform</h3>
              <ul className="mt-4 space-y-3 text-sm">
                <li>
                  <a href="#features" className="text-slate-300 hover:text-white">
                    Platform
                  </a>
                </li>
                <li>
                  <a href="#roles" className="text-slate-300 hover:text-white">
                    Built for every role
                  </a>
                </li>
                <li>
                  <a href="#roadmap" className="text-slate-300 hover:text-white">
                    Roadmap
                  </a>
                </li>
                <li>
                  <Link href="/login" className="text-slate-300 hover:text-white">
                    Log in
                  </Link>
                </li>
              </ul>
            </div>
          </div>

          <div className="mt-12 border-t border-white/10 pt-8 text-center text-xs text-slate-400">
            © {new Date().getFullYear()} GlacierHCM. All rights reserved.
          </div>
        </div>
      </footer>
    </main>
  );
}
