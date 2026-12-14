import {
  MESSAGE_REQUEST_TIMEOUT_MS,
  MessageDeliveryError,
  renderAuthCodeText,
  renderInviteText,
  type AuthCodeMessage,
  type InviteMessage,
  type MessageChannel,
  type MessageChannelProvider,
  type SendResult,
} from "./types";

interface TermiiResponseBody {
  message_id?: string;
  message?: string;
  code?: string;
}

/**
 * Termii adapter (plain REST, no SDK) — Nigeria-focused SMS. SMS only; WhatsApp is not offered here.
 *
 * Env:
 *  - TERMII_API_KEY
 *  - TERMII_SENDER_ID        approved sender ID (Termii rejects unregistered ones on the dnd route)
 *  - TERMII_SMS_CHANNEL      optional: "dnd" (default — also reaches numbers on Nigeria's Do-Not-Disturb
 *                            list; needs an approved sender ID) or "generic" (cheaper, skips DND numbers)
 *  - TERMII_API_BASE_URL     optional: your account's base URL (shown in the Termii dashboard), default
 *                            https://api.ng.termii.com
 */
export class TermiiProvider implements MessageChannelProvider {
  readonly name = "termii";

  isConfigured(channel: MessageChannel): boolean {
    return channel === "sms" && Boolean(process.env.TERMII_API_KEY && process.env.TERMII_SENDER_ID);
  }

  async sendAuthCode(message: AuthCodeMessage): Promise<SendResult> {
    if (!this.isConfigured(message.channel)) {
      throw new MessageDeliveryError(this.name, `not configured for ${message.channel}`);
    }
    return this.sendText(message.to, renderAuthCodeText(message.code, message.ttlMinutes));
  }

  async sendInvite(message: InviteMessage): Promise<SendResult> {
    if (!this.isConfigured("sms")) throw new MessageDeliveryError(this.name, "not configured for sms");
    return this.sendText(message.to, renderInviteText(message));
  }

  private async sendText(to: string, text: string): Promise<SendResult> {

    const baseUrl = (process.env.TERMII_API_BASE_URL || "https://api.ng.termii.com").replace(/\/+$/, "");
    const smsChannel = process.env.TERMII_SMS_CHANNEL === "generic" ? "generic" : "dnd";

    let response: Response;
    try {
      response = await fetch(`${baseUrl}/api/sms/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          api_key: process.env.TERMII_API_KEY,
          // Termii wants the number in international format without the leading "+".
          to: to.replace(/^\+/, ""),
          from: process.env.TERMII_SENDER_ID,
          sms: text,
          type: "plain",
          channel: smsChannel,
        }),
        signal: AbortSignal.timeout(MESSAGE_REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw new MessageDeliveryError(this.name, err instanceof Error ? err.message : "network error");
    }

    const body = (await response.json().catch(() => undefined)) as TermiiResponseBody | undefined;
    if (!response.ok) {
      const detail = body?.message ? `${response.status}: ${body.message}` : `HTTP ${response.status}`;
      throw new MessageDeliveryError(this.name, detail);
    }
    // A 200 without a message_id is not an accepted message — don't report success we can't confirm.
    if (!body?.message_id) {
      throw new MessageDeliveryError(this.name, body?.message ?? "no message id returned");
    }
    return { messageId: body.message_id };
  }
}
