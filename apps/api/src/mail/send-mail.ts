import type { MailMessage, MailSender } from "./mail-sender";
import { ZeptoMailSender } from "./zeptomail-sender";
import { SmtpMailSender } from "./smtp-mail-sender";

// Unchanged from the original ZeptoMail-only value (research.md §3/§4's 5-second wrapper-resolves
// guarantee, asserted by mailer.test.ts, depends on this staying well under 5000) — SmtpMailSender's
// own internal per-phase timeouts (below this) are what actually bound an SMTP send; this remains the
// backstop for both providers, not the primary cutoff for either.
const SEND_TIMEOUT_MS = 3000;

/** `MAIL_PROVIDER=smtp` selects `SmtpMailSender`; anything else (including unset) keeps the existing
 * `ZeptoMailSender` default — no env change required for any environment already configured with
 * `MAIL_API_TOKEN`/`MAIL_FROM_EMAIL`. Exported (not just used internally at module load) so this
 * selection logic itself has a direct test seam, independent of `__setMailSenderForTesting`. */
export function createDefaultSender(): MailSender {
  return (process.env.MAIL_PROVIDER ?? "api").trim().toLowerCase() === "smtp" ? new SmtpMailSender() : new ZeptoMailSender();
}

let activeSender: MailSender = createDefaultSender();

/** Test-only seam — never called outside tests. Lets tests install a fake `MailSender` to prove the
 * wrapper guarantees below hold independent of which provider is active (Email API Mailer spec, User
 * Story 2). Re-exported from `tenant-auth/mailer.ts` for existing call sites/tests. */
export function __setMailSenderForTesting(sender: MailSender): void {
  activeSender = sender;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Mail send timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * The single place the non-blocking-failure, skip-when-unconfigured, and bounded-timeout guarantees
 * live (research.md §3, §4 of specs/016-email-api-mailer) — enforced once, around whichever
 * `MailSender` is active, rather than duplicated inside each adapter. Extracted out of
 * `tenant-auth/mailer.ts` (Course Marketplace Updates, spec 032, research.md §8) so a non-auth email
 * (e.g. course-update-mailer.ts) can reuse the exact same guarantees without either duplicating this
 * logic or piling course-marketplace concerns into a tenant-auth-named file. Callers MUST NOT let a
 * rejection here fail the operation that triggered it — the account is created/reset-token issued/
 * notification triggered regardless; a fresh email can always be re-triggered.
 */
export async function sendMail(message: MailMessage): Promise<void> {
  await trySendMail(message);
}

/** Same guarantee as `sendMail` (never throws), but reports whether delivery failed so a caller that
 * wants to retry can. An unconfigured provider counts as "nothing to retry", not a failure. */
export async function trySendMail(message: MailMessage): Promise<boolean> {
  if (!activeSender.isConfigured()) {
    console.warn(`Mail provider not configured — skipping email to ${message.to}`);
    return true;
  }
  try {
    await withTimeout(activeSender.send(message), SEND_TIMEOUT_MS);
    return true;
  } catch (err) {
    console.error(`Failed to send email to ${message.to}:`, err);
    return false;
  }
}
