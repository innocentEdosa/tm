/**
 * Shared HTML/text template shell for every transactional email GlacierHCM sends (research.md §1–§5,
 * data-model.md, contracts/email-template-builders.md). Nothing outside this file knows the visual
 * design tokens or the table-based/inline-style layout rules email clients require (research.md §4)
 * — `mailer.ts` only ever sees the finished `{ subject, text, html }` a builder function below
 * returns.
 */

const COLOR_PRIMARY = "#0F172A";
const COLOR_ACCENT = "#1A56DB";
const COLOR_ACCENT_SOFT = "#EAF2FF";
const COLOR_BORDER = "#DCE8FA";
const COLOR_BACKGROUND = "#F5F8FD";
const COLOR_TEXT = "#1E293B";
const COLOR_MUTED = "#64748B";
const FONT_STACK =
  "'Plus Jakarta Sans', -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
const MONO_STACK = "'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace";
const TAGLINE = "Work. Grow. Succeed.";

export interface EmailTemplateResult {
  subject: string;
  text: string;
  html: string;
}

interface EmailBlock {
  html: string;
  text: string;
}

/** The only place user-/tenant-supplied text is made HTML-safe before interpolation (spec FR-007). */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** HTML fragment → plain text for the text/plain part: drops our own static tags, then decodes the
 * entities `escapeHtml` produced so the text version shows the real characters. */
function toPlain(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function paragraph(text: string): EmailBlock {
  return {
    html: `<p style="margin:0 0 18px 0;font-size:16px;line-height:26px;color:${COLOR_TEXT};">${text}</p>`,
    text: `${toPlain(text)}\n`,
  };
}

/** A single "Label: value" line — the labeled-fact treatment spec FR-001/FR-002/FR-006 require for
 * the login email, tenant name, etc., never folded silently into prose. `value` is escaped for HTML
 * here; callers pass the raw value and never need to escape it themselves. */
function factRow(label: string, rawValue: string): EmailBlock {
  const safeLabel = escapeHtml(label);
  const safeValue = escapeHtml(rawValue);
  return {
    html: `<p style="margin:0 0 8px 0;font-size:15px;line-height:22px;"><strong style="color:${COLOR_PRIMARY};">${safeLabel}:</strong> <span style="color:${COLOR_TEXT};">${safeValue}</span></p>`,
    text: `${label}: ${rawValue}`,
  };
}

/** Short numbered "what to do next" list. Items are trusted static copy (not user input). */
function steps(items: string[]): EmailBlock {
  const rows = items
    .map(
      (item, i) => `<tr>
        <td valign="top" style="padding:0 12px 10px 0;width:28px;">
          <div style="width:24px;height:24px;line-height:24px;border-radius:12px;background-color:${COLOR_ACCENT_SOFT};color:${COLOR_ACCENT};font-size:13px;font-weight:700;text-align:center;">${i + 1}</div>
        </td>
        <td valign="top" style="padding:2px 0 10px 0;font-size:15px;line-height:22px;color:${COLOR_TEXT};">${item}</td>
      </tr>`,
    )
    .join("\n");
  return {
    html: `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 12px 0;">${rows}</table>`,
    text: items.map((item, i) => `${i + 1}. ${toPlain(item)}`).join("\n"),
  };
}

/** The highlighted, hard-to-miss one-time-password card (spec SC-003 — findable within 5 seconds).
 * Copy-friendliness: the password is one unbroken monospace run with NO letter-spacing and no inserted
 * characters (so a copy never picks up stray spaces), `user-select:all` makes a single click/tap
 * select the whole value, and it also sits alone on its own line in the plain-text version. */
function otpBlock(otp: string, validityHours: number): EmailBlock {
  const safeOtp = escapeHtml(otp);
  const hourWord = validityHours === 1 ? "hour" : "hours";
  return {
    html: `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0 24px 0;background-color:${COLOR_ACCENT_SOFT};border:1px solid ${COLOR_BORDER};border-radius:16px;">
      <tr>
        <td align="center" style="padding:24px 16px 8px 16px;">
          <span style="display:block;font-size:12px;font-weight:700;color:${COLOR_MUTED};text-transform:uppercase;letter-spacing:0.12em;">Your one-time password</span>
        </td>
      </tr>
      <tr>
        <td align="center" style="padding:4px 16px 4px 16px;">
          <span style="display:inline-block;font-family:${MONO_STACK};font-size:26px;line-height:34px;font-weight:700;color:${COLOR_PRIMARY};background-color:#ffffff;border:1px dashed ${COLOR_ACCENT};border-radius:10px;padding:10px 18px;-webkit-user-select:all;user-select:all;word-break:break-all;">${safeOtp}</span>
        </td>
      </tr>
      <tr>
        <td align="center" style="padding:8px 16px 4px 16px;">
          <span style="font-size:13px;line-height:20px;color:${COLOR_MUTED};">Tap or double-click the password to select it, then copy.</span>
        </td>
      </tr>
      <tr>
        <td align="center" style="padding:4px 16px 22px 16px;">
          <span style="font-size:14px;line-height:20px;color:${COLOR_TEXT};">This password expires in <strong>${validityHours} ${hourWord}</strong>.</span>
        </td>
      </tr>
    </table>`,
    text: `Your one-time password (copy the line below):\n\n${otp}\n\nIt expires in ${validityHours} ${hourWord}.`,
  };
}

/** The highlighted action — a button in HTML (spec FR-004), a plain URL in text and repeated under
 * the button in HTML too, since a real `<button>`/JS click handler isn't reliable in email and the raw
 * URL must stay copy-pasteable (research.md §4). */
function ctaButton(url: string, label: string, fallbackLead = "Or open this link:"): EmailBlock {
  const safeUrl = escapeHtml(url);
  const safeLabel = escapeHtml(label);
  return {
    html: `<div style="margin:8px 0 14px 0;text-align:center;">
      <a href="${safeUrl}" style="display:inline-block;background-color:${COLOR_ACCENT};color:#ffffff;font-weight:700;font-size:16px;padding:14px 32px;border-radius:10px;text-decoration:none;">${safeLabel}</a>
    </div>
    <p style="margin:0 0 20px 0;font-size:13px;line-height:20px;color:${COLOR_MUTED};text-align:center;word-break:break-all;">${escapeHtml(fallbackLead)}<br /><a href="${safeUrl}" style="color:${COLOR_ACCENT};text-decoration:underline;">${safeUrl}</a></p>`,
    text: `${label}: ${url}`,
  };
}

/** Two-tone wordmark matching the product branding: "Glacier" in the dark brand colour, "HCM" in blue. */
function wordmark(sizePx: number): string {
  return `<span style="font-size:${sizePx}px;font-weight:800;letter-spacing:-0.02em;font-family:${FONT_STACK};color:${COLOR_PRIMARY};">Glacier<span style="color:${COLOR_ACCENT};">HCM</span></span>`;
}

/** The one shared, brand-consistent wrapper every email variant renders through (research.md §3–§4):
 * a centered, 600px-max, table-based card with a wordmark header, an event-specific heading (with an
 * optional blue accent line, e.g. the organization name) and body blocks, and a branded footer. No
 * `<style>` block is relied on — every rule is inline. */
function renderShell(
  heading: string,
  blocks: EmailBlock[],
  footerNote: string,
  headingAccent?: string,
): { html: string; text: string } {
  const bodyHtml = blocks.map((block) => block.html).join("\n");
  const bodyText = blocks.map((block) => block.text).join("\n\n");
  const safeHeading = escapeHtml(heading);
  const accentHtml = headingAccent
    ? `<br /><span style="color:${COLOR_ACCENT};">${escapeHtml(headingAccent)}</span>`
    : "";

  const html = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  </head>
  <body style="margin:0;padding:0;background-color:${COLOR_BACKGROUND};font-family:${FONT_STACK};">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:${COLOR_BACKGROUND};padding:32px 16px;">
      <tr>
        <td align="center">
          <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background-color:#ffffff;border:1px solid ${COLOR_BORDER};border-radius:16px;">
            <tr>
              <td style="padding:32px 40px 20px 40px;border-bottom:1px solid ${COLOR_BORDER};">
                ${wordmark(20)}
              </td>
            </tr>
            <tr>
              <td style="padding:32px 40px 0 40px;">
                <h1 style="margin:0;font-size:32px;line-height:40px;color:${COLOR_PRIMARY};font-weight:800;letter-spacing:-0.02em;font-family:${FONT_STACK};">${safeHeading}${accentHtml}</h1>
              </td>
            </tr>
            <tr>
              <td style="padding:20px 40px 0 40px;">
                ${bodyHtml}
              </td>
            </tr>
            <tr>
              <td style="padding:4px 40px 24px 40px;">
                <p style="margin:0;font-size:13px;line-height:20px;color:${COLOR_MUTED};">${footerNote}</p>
              </td>
            </tr>
            <tr>
              <td style="padding:20px 40px 28px 40px;border-top:1px solid ${COLOR_BORDER};">
                <table role="presentation" cellpadding="0" cellspacing="0">
                  <tr>
                    <td style="padding-right:16px;border-right:1px solid ${COLOR_BORDER};">${wordmark(15)}</td>
                    <td style="padding-left:16px;font-size:13px;color:${COLOR_MUTED};">${TAGLINE}</td>
                  </tr>
                </table>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;

  const fullHeading = headingAccent ? `${heading} ${headingAccent}` : heading;
  const text = `${fullHeading}\n\n${bodyText}\n\n${footerNote}\n\n— GlacierHCM · ${TAGLINE}`;

  return { html, text };
}

export interface TenantCreationEmailInput {
  loginEmail: string;
  tenantName: string;
  oneTimePassword: string;
  otpValidityHours: number;
  /** Absolute link to the tenant's own login page; the sign-in button is omitted when absent. */
  loginUrl?: string;
}

export function buildTenantCreationEmail(input: TenantCreationEmailInput): EmailTemplateResult {
  const blocks: EmailBlock[] = [
    paragraph(
      `Your organization, <strong>${escapeHtml(input.tenantName)}</strong>, is now set up on GlacierHCM. You've been assigned as the first administrator.`,
    ),
    paragraph("Sign in to get started, create courses and invite your team."),
    factRow("Organization", input.tenantName),
    factRow("Login email", input.loginEmail),
    otpBlock(input.oneTimePassword, input.otpValidityHours),
    ...(input.loginUrl ? [ctaButton(input.loginUrl, "Sign in to your workspace")] : []),
    paragraph("<strong>Getting started takes a minute:</strong>"),
    steps([
      input.loginUrl ? "Open your workspace using the button above." : "Open your workspace sign-in page.",
      "Enter your login email and the one-time password.",
      "Choose your own password — you'll be asked to right after signing in.",
    ]),
  ];
  const footerNote = `For your security, this one-time password can only be used once and expires in ${input.otpValidityHours} hours. If you weren't expecting this email, you can safely ignore it.`;
  const { html, text } = renderShell("Welcome to", blocks, footerNote, input.tenantName);

  return { subject: "Welcome to GlacierHCM — set up your account", text, html };
}

export interface MemberInviteEmailInput {
  loginEmail: string;
  tenantName: string;
  oneTimePassword: string;
  otpValidityHours: number;
  /** Absolute link to the tenant's own login page; the sign-in button is omitted when absent. */
  loginUrl?: string;
}

export function buildMemberInviteEmail(input: MemberInviteEmailInput): EmailTemplateResult {
  const blocks: EmailBlock[] = [
    paragraph(
      `You've been invited to join <strong>${escapeHtml(input.tenantName)}</strong> on GlacierHCM. Use the one-time password below to sign in for the first time and get started.`,
    ),
    factRow("Organization", input.tenantName),
    factRow("Login email", input.loginEmail),
    otpBlock(input.oneTimePassword, input.otpValidityHours),
    ...(input.loginUrl ? [ctaButton(input.loginUrl, "Sign in to join")] : []),
    paragraph("<strong>How to get started:</strong>"),
    steps([
      input.loginUrl ? "Click the sign-in button above." : "Open your organization's sign-in page.",
      "Enter your login email and the one-time password.",
      "Set your own password and you're in.",
    ]),
  ];
  const footerNote = `For your security, this one-time password can only be used once and expires in ${input.otpValidityHours} hours. If you weren't expecting this invitation, you can safely ignore this email.`;
  const { html, text } = renderShell("You're invited to join", blocks, footerNote, input.tenantName);

  return { subject: `You've been invited to join ${input.tenantName} on GlacierHCM`, text, html };
}

export interface PasswordResetEmailInput {
  resetLink: string;
  linkValidityHours: number;
}

export function buildPasswordResetEmail(input: PasswordResetEmailInput): EmailTemplateResult {
  const hourWord = input.linkValidityHours === 1 ? "hour" : "hours";
  const blocks: EmailBlock[] = [
    paragraph(
      "We received a request to reset your GlacierHCM password. Click the button below to set a new password for your account.",
    ),
    ctaButton(
      input.resetLink,
      "Reset password",
      "If the button doesn't work, copy and paste the link below into your browser:",
    ),
    paragraph(`This link expires in <strong>${input.linkValidityHours} ${hourWord}</strong> and can only be used once.`),
  ];
  const footerNote = "If you didn't request a password reset, you can ignore this email. Your password will remain unchanged.";
  const { html, text } = renderShell("Reset your password", blocks, footerNote);

  return { subject: "Reset your GlacierHCM password", text, html };
}

export interface LoginCodeEmailInput {
  code: string;
  validityMinutes: number;
  /** What the code is for — drives the heading/subject only. */
  purpose: "login" | "password_reset" | "email_verify";
}

function loginCodeBlock(code: string, validityMinutes: number): EmailBlock {
  const safeCode = escapeHtml(code);
  return {
    html: `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0 24px 0;background-color:${COLOR_ACCENT_SOFT};border:1px solid ${COLOR_BORDER};border-radius:16px;">
      <tr>
        <td align="center" style="padding:24px 16px 8px 16px;">
          <span style="display:block;font-size:12px;font-weight:700;color:${COLOR_MUTED};text-transform:uppercase;letter-spacing:0.12em;">Your verification code</span>
        </td>
      </tr>
      <tr>
        <td align="center" style="padding:4px 16px 4px 16px;">
          <span style="display:inline-block;font-family:${MONO_STACK};font-size:32px;line-height:40px;font-weight:700;letter-spacing:0.2em;color:${COLOR_PRIMARY};background-color:#ffffff;border:1px dashed ${COLOR_ACCENT};border-radius:10px;padding:10px 18px;-webkit-user-select:all;user-select:all;">${safeCode}</span>
        </td>
      </tr>
      <tr>
        <td align="center" style="padding:8px 16px 22px 16px;">
          <span style="font-size:14px;line-height:20px;color:${COLOR_TEXT};">This code expires in <strong>${validityMinutes} ${validityMinutes === 1 ? "minute" : "minutes"}</strong> and can only be used once.</span>
        </td>
      </tr>
    </table>`,
    text: `Your verification code:\n\n${code}\n\nIt expires in ${validityMinutes} ${validityMinutes === 1 ? "minute" : "minutes"} and can only be used once.`,
  };
}

/** Verification-code email (passwordless sign-in, password reset by code). */
export function buildLoginCodeEmail(input: LoginCodeEmailInput): EmailTemplateResult {
  const isReset = input.purpose === "password_reset";
  const isVerify = input.purpose === "email_verify";
  const blocks: EmailBlock[] = [
    paragraph(
      isReset
        ? "Use this code to reset your GlacierHCM password."
        : isVerify
          ? "Use this code to verify your email address on GlacierHCM."
          : "Use this code to sign in to your GlacierHCM account.",
    ),
    loginCodeBlock(input.code, input.validityMinutes),
  ];
  const footerNote = isReset
    ? "If you didn't request this, you can ignore this email. Your password will remain unchanged."
    : isVerify
      ? "If you didn't ask to verify this email address, you can ignore this email. Never share this code with anyone."
      : "If you didn't try to sign in, you can ignore this email. Never share this code with anyone.";
  const heading = isReset ? "Reset your password" : isVerify ? "Verify your email" : "Your sign-in code";
  const { html, text } = renderShell(heading, blocks, footerNote);

  return {
    subject: isReset ? "Your GlacierHCM password reset code" : isVerify ? "Your GlacierHCM email verification code" : "Your GlacierHCM sign-in code",
    text,
    html,
  };
}

export interface CourseUpdateAvailableEmailInput {
  courseTitle: string;
  manageUrl: string;
}

/** Course Marketplace Updates (spec 032) — sent to every `course.manage` holder on a tenant when the
 * platform course they cloned has been edited since (research.md §8). */
export function buildCourseUpdateAvailableEmail(input: CourseUpdateAvailableEmailInput): EmailTemplateResult {
  const blocks: EmailBlock[] = [
    paragraph("This course has been updated since it was added to your organization's catalog."),
    paragraph("Review the changes and decide whether to apply the latest version or keep the one currently in your catalog."),
    ctaButton(input.manageUrl, "Review update"),
  ];
  const footerNote = "Your course stays exactly as it is until you choose to apply the update — nothing changes automatically.";
  const { html, text } = renderShell("An update is available", blocks, footerNote, input.courseTitle);

  return { subject: `Update available: ${input.courseTitle}`, text, html };
}

export interface TnaAssignmentEmailInput {
  exerciseTitle: string;
  endDate: string;
  respondUrl: string;
}

/** Training Needs Analysis — sent to each participant once, at the moment an exercise moves from
 * `draft` to `active` and their `tna_assignments` row is created (tna-assignment-mailer.ts). This is
 * the only notification this feature sends — no deadline-reminder cron exists in this codebase, so a
 * participant otherwise has to already hold `tna.manage`/`tna.view` (to see the Strategy nav entry)
 * or be handed a direct link to discover a role-/user-targeted assignment. */
export function buildTnaAssignmentEmail(input: TnaAssignmentEmailInput): EmailTemplateResult {
  const blocks: EmailBlock[] = [
    paragraph(
      `Your organization has asked you to complete <strong>${escapeHtml(input.exerciseTitle)}</strong>, due by <strong>${escapeHtml(input.endDate)}</strong>. Your answers help shape the training your team receives.`,
    ),
    ctaButton(input.respondUrl, "Complete Training Needs Analysis"),
  ];
  const footerNote = "You can save your progress and come back before the deadline.";
  const { html, text } = renderShell("You have a Training Needs Analysis to complete:", blocks, footerNote, input.exerciseTitle);

  return { subject: `Action needed: ${input.exerciseTitle}`, text, html };
}


export interface TnaRevisionEmailInput {
  exerciseTitle: string;
  endDate: string;
  note: string;
  respondUrl: string;
}

/** Sent when an approver or HR sends a submitted TNA response back to its author for changes. Carries
 * a fresh no-login link (the previous one is retired when the revision is requested). */
export function buildTnaRevisionEmail(input: TnaRevisionEmailInput): EmailTemplateResult {
  const blocks: EmailBlock[] = [
    paragraph(
      `A reviewer asked you to revise your response to <strong>${escapeHtml(input.exerciseTitle)}</strong>. It is due by <strong>${escapeHtml(input.endDate)}</strong>.`,
    ),
    paragraph(`<strong>Their note:</strong> ${escapeHtml(input.note)}`),
    ctaButton(input.respondUrl, "Revise your response"),
  ];
  const { html, text } = renderShell(
    "Changes requested on your response to",
    blocks,
    "Your previous answers are saved — update what's needed and submit again.",
    input.exerciseTitle,
  );
  return { subject: `Changes requested: ${input.exerciseTitle}`, text, html };
}

export interface TnaReminderEmailInput {
  exerciseTitle: string;
  endDate: string;
  /** Only changes the wording. */
  kind: "due_soon" | "due_today";
  respondUrl: string;
}

/** Scheduled reminder to a participant who still hasn't submitted. The link is the in-app page (login
 * required): the no-login link's raw token is never stored, so it can't be repeated here. */
export function buildTnaReminderEmail(input: TnaReminderEmailInput): EmailTemplateResult {
  const when = input.kind === "due_today" ? "is due <strong>today</strong>" : `is due on <strong>${escapeHtml(input.endDate)}</strong>`;
  const heading = input.kind === "due_today" ? `Due today: ${input.exerciseTitle}` : `Reminder: ${input.exerciseTitle}`;
  const blocks: EmailBlock[] = [
    paragraph(`Your Training Needs Analysis <strong>${escapeHtml(input.exerciseTitle)}</strong> ${when}, and we haven't received your response yet.`),
    ctaButton(input.respondUrl, "Complete Training Needs Analysis"),
  ];
  const { html, text } = renderShell(
    input.kind === "due_today" ? "Due today:" : "Friendly reminder:",
    blocks,
    "You can save your progress and come back before the deadline. You can also use the link in your original invitation email.",
    input.exerciseTitle,
  );
  return { subject: heading, text, html };
}

export interface DemoRequestNotificationEmailInput {
  fullName: string;
  workEmail: string;
  companyName: string;
  country: string | null;
  phone: string | null;
  teamSize: string | null;
  message: string | null;
}

/** Sent to `DEMO_REQUEST_NOTIFY_EMAIL` (demo-requests/demo-request-routes.ts) whenever someone
 * submits the "Request a demo" form on the root-domain marketing homepage — an admin follow-up
 * nudge, not a transactional email to the requester themselves. */
export function buildDemoRequestNotificationEmail(input: DemoRequestNotificationEmailInput): EmailTemplateResult {
  const blocks: EmailBlock[] = [
    paragraph("Someone requested a demo of GlacierHCM from the homepage."),
    factRow("Name", input.fullName),
    factRow("Work email", input.workEmail),
    factRow("Company", input.companyName),
    ...(input.country ? [factRow("Country", input.country)] : []),
    ...(input.phone ? [factRow("Phone", input.phone)] : []),
    ...(input.teamSize ? [factRow("Team size", input.teamSize)] : []),
    ...(input.message ? [paragraph(escapeHtml(input.message))] : []),
  ];
  const { html, text } = renderShell("New demo request", blocks, "Reply directly to their work email to follow up.");
  return { subject: `New demo request — ${input.companyName}`, text, html };
}
