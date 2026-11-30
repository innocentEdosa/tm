import Image from "next/image";
import Link from "next/link";
import {
  Sparkles,
  UserCog,
  Users,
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
  // Play, Volume2 — only used by the hidden video section below; re-add when it's restored.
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
    icon: UserCog,
    scope: "Organization",
    title: "HR Admins",
    body: "Configure authentication, roles, departments, and forms — and author the courses and assessments the org runs on.",
    chips: ["Roles & departments", "Forms", "Courses & assessments"],
    iconChip: "bg-sky-100 text-sky-700 ring-sky-200",
    pill: "bg-sky-50 text-sky-700 ring-sky-200",
    dot: "bg-sky-400",
  },
  {
    icon: Users,
    scope: "Department",
    title: "Managers",
    body: "Review and approve Training Requests, see department-scoped progress, and keep their team's plan on track.",
    chips: ["Training requests", "Team progress", "Team plan"],
    iconChip: "bg-emerald-100 text-emerald-700 ring-emerald-200",
    pill: "bg-emerald-50 text-emerald-700 ring-emerald-200",
    dot: "bg-emerald-400",
  },
  {
    icon: GraduationCap,
    scope: "Personal",
    title: "Learners",
    body: "A My Learning space for assigned courses and assessments, plus a Skill Profile that tracks progress over time.",
    chips: ["My Learning", "Assessments", "Skill Profile"],
    iconChip: "bg-amber-100 text-amber-700 ring-amber-200",
    pill: "bg-amber-50 text-amber-700 ring-amber-200",
    dot: "bg-amber-400",
  },
];

// Per-card icon tints for the platform grid (full class names so Tailwind can see them).
const featureAccents = [
  "bg-sky-100 text-sky-700 ring-sky-200",
  "bg-violet-100 text-violet-700 ring-violet-200",
  "bg-emerald-100 text-emerald-700 ring-emerald-200",
  "bg-amber-100 text-amber-700 ring-amber-200",
];

const audienceSegments = [
  {
    image: "/audience/growing-teams.webp",
    title: "Growing teams",
    body: "New hires get a structured path from day one, and the courses, quizzes, and departments you set up today keep working as headcount doubles — no re-platforming required.",
  },
  {
    image: "/audience/multi-department.webp",
    title: "Multi-department organizations",
    body: "Give Engineering, Sales, and Operations their own scoped roles and permissions, bring everyone in at once with bulk import, and keep the whole org visible from a single console.",
  },
  {
    image: "/audience/hr-compliance.webp",
    // Portrait photo cropped into a 4:3 card — bias the crop up so the face and handshake stay in frame.
    imagePosition: "center 40%",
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
          <Link href="/login" className="btn btn-primary btn-md">
            Log in
          </Link>
        </div>
      </header>

      {/* ─── Hero ─── */}
      <section className="relative flex min-h-[90vh] items-center overflow-hidden bg-sky-50 px-6 py-20">
        <div className="relative mx-auto grid w-full max-w-6xl gap-12 lg:grid-cols-2 lg:items-center">
          <div>
            <h1 className="font-heading text-4xl font-bold leading-tight tracking-tight text-primary text-balance md:text-5xl">
              Learning and development, run like it matters to the business.
            </h1>
            <p className="mt-5 max-w-lg text-base text-secondary">
              Create better learning experiences, track meaningful skill growth, and turn workforce
              development into measurable business outcomes — all from one workspace.
            </p>
            <div className="mt-8 flex flex-wrap items-center gap-4">
              <Link href="/login" className="btn btn-primary btn-lg">
                Log in
              </Link>
              <Link href="/request-demo" className="btn btn-lg border-2 border-primary bg-transparent text-primary hover:bg-primary/5">
                Request a demo
              </Link>
            </div>
          </div>

          {/* Real product screenshots: the AI course builder in front, the skills analytics view
              behind it. */}
          <div className="relative pb-16 md:pb-20">
            <Image
              src="/hero/skills-analytics.jpg"
              alt="Learning analytics view showing course completion and assessment scores"
              width={1400}
              height={709}
              priority
              sizes="(min-width: 1024px) 560px, 90vw"
              className="w-[88%] rounded-xl border border-border shadow-card-lg"
            />
            <Image
              src="/hero/ai-course-builder.jpg"
              alt="AI course builder with a course topic, audience and learning objectives filled in"
              width={1400}
              height={709}
              priority
              sizes="(min-width: 1024px) 480px, 80vw"
              className="absolute right-0 bottom-0 w-[76%] rounded-xl border border-border shadow-card-lg"
            />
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
            {audienceSegments.map(({ image, imagePosition, title, body }) => (
              <div key={title}>
                {/* eslint-disable-next-line @next/next/no-img-element -- placeholder source today, swapped for a real photo/screenshot URL later */}
                <img
                  src={image}
                  alt={title}
                  style={imagePosition ? { objectPosition: imagePosition } : undefined}
                  className="aspect-[4/3] w-full rounded-xl border border-border object-cover"
                />
                <h3 className="mt-5 text-h2">{title}</h3>
                <p className="mt-2 text-body">{body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>



      {/* ─── Platform feature grid ─── */}
      <section className="relative overflow-hidden bg-sky-50 px-6 py-24">
        {/* Flat dot grid texture — no blurred glows. */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0"
          style={{
            backgroundImage: "radial-gradient(rgba(14, 116, 144, 0.14) 1px, transparent 1px)",
            backgroundSize: "28px 28px",
          }}
        />
        <div className="relative mx-auto max-w-6xl">
          <div className="mx-auto max-w-5xl text-center">
            <h2 className="font-heading text-4xl font-bold leading-tight tracking-tight text-primary text-balance md:whitespace-nowrap md:text-5xl">
              Everything a <span className="text-cta">training program needs.</span>
            </h2>
            <p className="mx-auto mt-4 max-w-2xl text-base text-secondary">
              Bring your entire training operation together — from learning content and assessments
              to people management and business goals, all in one place.
            </p>
          </div>
          <div className="mt-14 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {platformFeatures.map(({ icon: Icon, title, body }, i) => {
              const accent = featureAccents[i % featureAccents.length];
              return (
                <div
                  key={title}
                  className="group relative rounded-2xl border border-sky-100 bg-white p-6 shadow-card-sm transition duration-200 hover:-translate-y-1 hover:border-sky-200 hover:shadow-card-md"
                >
                  <div className="flex items-start justify-between">
                    <span
                      className={`flex h-11 w-11 items-center justify-center rounded-xl ring-1 ring-inset ${accent}`}
                    >
                      <Icon className="h-5 w-5" />
                    </span>
                    <span className="font-heading text-xs font-semibold tabular-nums text-slate-400">
                      {String(i + 1).padStart(2, "0")}
                    </span>
                  </div>
                  <h3 className="mt-5 font-heading text-lg font-semibold text-primary">{title}</h3>
                  <p className="mt-2 text-sm leading-relaxed text-secondary">{body}</p>
                </div>
              );
            })}
          </div>
        </div>
      </section>

      {/* ─── Built for every role ─── */}
      <section id="roles" className="relative overflow-hidden bg-white px-6 py-24">
        <div className="relative mx-auto max-w-6xl">
          <div className="mx-auto max-w-5xl text-center">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-white px-4 py-1.5 text-sm font-semibold text-primary">
              <ShieldCheck className="h-3.5 w-3.5 text-cta" />
              Role-based access
            </span>
            <h2 className="mt-4 font-heading text-4xl font-bold leading-tight tracking-tight text-primary text-balance md:whitespace-nowrap md:text-5xl">
              Built for every role in the <span className="text-cta">workspace.</span>
            </h2>
            <p className="mx-auto mt-4 max-w-2xl text-base text-secondary">
              Role-based dashboards and permissions mean everyone sees exactly what their job needs —
              nothing more, nothing less.
            </p>
          </div>

          <div className="mt-12 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {roleCards.map(({ icon: Icon, scope, title, body, chips, iconChip, pill, dot }) => (
              <div
                key={title}
                className="group relative flex flex-col overflow-hidden rounded-2xl border border-border bg-white p-6"
              >
                <div className="flex items-start justify-between gap-3">
                  <span className={`flex h-11 w-11 items-center justify-center rounded-xl ring-1 ring-inset ${iconChip}`}>
                    <Icon className="h-5 w-5" />
                  </span>
                  <span className={`rounded-full px-2.5 py-1 text-[11px] font-semibold ring-1 ring-inset ${pill}`}>
                    {scope}
                  </span>
                </div>
                <h3 className="mt-5 font-heading text-xl font-semibold text-primary">{title}</h3>
                <p className="mt-2 text-sm leading-relaxed text-secondary">{body}</p>
                <ul className="mt-5 space-y-2 border-t border-border pt-4">
                  {chips.map((chip) => (
                    <li key={chip} className="flex items-center gap-2 text-sm font-medium text-primary">
                      <span className={`h-1.5 w-1.5 rounded-full ${dot}`} />
                      {chip}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ─── Roadmap ─── */}
      <section id="roadmap" className="bg-surface px-6 py-20">
        <div className="mx-auto max-w-6xl">
          <div className="mx-auto max-w-2xl text-center">
            <h2 className="text-display">
              <span className="text-cta">Everything you need,</span> all in one place.
            </h2>
            <p className="mt-3 text-body-lg">
              Explore the tools and capabilities that make managing, delivering, and measuring
              training easier.
            </p>
          </div>
          <div className="mt-12 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {roadmapItems.map(({ icon: Icon, title, body }) => (
              <div key={title} className="rounded-lg border border-border bg-white p-5">
                <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-slate-100 text-secondary">
                  <Icon className="h-4.5 w-4.5" />
                </span>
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

          {/* The wavy left edge is an inline SVG clip-path, approximating the reference's organic
              divider between the text panel and the photo. Photo: RDNE Stock project via Pexels. */}
          <div className="relative mt-4 h-[320px] lg:mt-0 lg:h-[460px]">
            <svg width="0" height="0" aria-hidden="true">
              <defs>
                <clipPath id="support-photo-wave" clipPathUnits="objectBoundingBox">
                  <path d="M0.22,0 C0.05,0.08 0.05,0.22 0.2,0.3 C0.35,0.38 0.32,0.52 0.14,0.58 C0,0.63 0,0.78 0.16,0.85 C0.27,0.9 0.24,0.95 0.32,1 L1,1 L1,0 Z" />
                </clipPath>
              </defs>
            </svg>
            {/* eslint-disable-next-line @next/next/no-img-element -- static local photo; clip-path styling is simpler on a plain img */}
            <img
              src="/support/support-team.jpg"
              alt="A team lead presenting a chart on a flipchart during a training session"
              className="h-full w-full object-cover"
              style={{ clipPath: "url(#support-photo-wave)", objectPosition: "center 40%" }}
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
      {/* Hidden for now — "See GlacierHCM in action" video section.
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

        // Placeholder imagery (placehold.co) — swap for a real video poster/embed once supplied.
        <div className="relative mx-auto mt-10 max-w-4xl overflow-hidden rounded-2xl border-4 border-cta">
          // placeholder source today, swapped for a real video poster later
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
      */}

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

          <div className="mt-12 border-t border-white/10 pt-8 text-center text-xs text-slate-400">
            © {new Date().getFullYear()} GlacierHCM. All rights reserved.
          </div>
        </div>
      </footer>
    </main>
  );
}
