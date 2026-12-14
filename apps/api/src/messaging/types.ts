/**
 * Provider-agnostic phone messaging (SMS / WhatsApp). The authentication code never imports a
 * vendor adapter — it only talks to `MessageChannelProvider` through `registry.ts`, so switching
 * Twilio ↔ Zoho CPaaS ↔ anything else is an env change, not a code change.
 *
 * The message is *semantic* (a code and its lifetime), not pre-rendered text: WhatsApp and Zoho
 * require pre-approved templates, so each adapter decides how to render it (free-form body vs.
 * template alias + variables).
 */
export type MessageChannel = "sms" | "whatsapp";

export interface AuthCodeMessage {
  channel: MessageChannel;
  /** Destination in E.164 format, e.g. `+2348012345678`. */
  to: string;
  /** The plaintext one-time code. Never logged by anything except the mock provider. */
  code: string;
  ttlMinutes: number;
}

/** "You were added — verify your number and set your password" SMS. Only SMS; free-form text, so providers
 * that need pre-approved templates (Zoho) don't implement it. */
export interface InviteMessage {
  channel: "sms";
  to: string;
  inviterName: string;
  companyName: string;
  link: string;
  validityDays: number;
}

export interface SendResult {
  messageId?: string;
}

export interface MessageChannelProvider {
  /** Short stable id, e.g. `twilio`. Used in logs and audit rows. */
  readonly name: string;
  /** True when the credentials this adapter needs for `channel` are present. */
  isConfigured(channel: MessageChannel): boolean;
  /** Throws `MessageDeliveryError` on any failure — never reports success it can't confirm. */
  sendAuthCode(message: AuthCodeMessage): Promise<SendResult>;
  /** Optional: providers that can't send arbitrary text (template-only vendors) leave this out. */
  sendInvite?(message: InviteMessage): Promise<SendResult>;
}

/** No usable provider for the channel (not configured, disabled, or mock blocked). Maps to HTTP 503. */
export class MessagingUnavailableError extends Error {
  constructor(
    public readonly channel: MessageChannel,
    reason: string,
  ) {
    super(`${channel} delivery unavailable: ${reason}`);
    this.name = "MessagingUnavailableError";
  }
}

/** The provider was reachable/configured but the send failed. Message never contains the code. */
export class MessageDeliveryError extends Error {
  constructor(
    public readonly provider: string,
    detail: string,
  ) {
    super(`${provider} send failed: ${detail}`);
    this.name = "MessageDeliveryError";
  }
}

export const MESSAGE_REQUEST_TIMEOUT_MS = 8000;

export function brandName(): string {
  return process.env.MESSAGING_BRAND_NAME || process.env.MAIL_FROM_NAME || "GlacierHCM";
}

/** Free-form text used by providers that accept an arbitrary body (Twilio SMS, Twilio WhatsApp sandbox). */
export function renderAuthCodeText(code: string, ttlMinutes: number): string {
  return `${brandName()}: your verification code is ${code}. It expires in ${ttlMinutes} minutes. Don't share it with anyone.`;
}

/** Keeps the whole SMS within one 160-character segment where possible: a long inviter/company name is
 * cut rather than letting the message spill into a second billable segment. */
export function renderInviteText(m: Pick<InviteMessage, "inviterName" | "companyName" | "link" | "validityDays">): string {
  const clip = (value: string, max: number) => (value.length > max ? value.slice(0, max).trimEnd() : value);
  return `${clip(m.inviterName, 24)} invited you to join ${clip(m.companyName, 24)}. Verify your number and set your password: ${m.link} (Expires in ${m.validityDays} days.)`;
}
