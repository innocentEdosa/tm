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

interface TwilioErrorBody {
  message?: string;
  code?: number;
}

interface TwilioMessageBody {
  sid?: string;
}

/**
 * Twilio adapter (plain REST, no SDK). Every Twilio-specific detail lives here.
 *
 * Env:
 *  - TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN                        (both channels)
 *  - SMS:       TWILIO_SMS_FROM (a Twilio number / alphanumeric id) or TWILIO_MESSAGING_SERVICE_SID
 *  - WhatsApp:  TWILIO_WHATSAPP_FROM (e.g. `whatsapp:+14155238886` for the sandbox)
 *               TWILIO_WHATSAPP_CONTENT_SID (optional `HX…` approved template; with it, the code is sent
 *               as variable `{{1}}` via ContentSid/ContentVariables. Without it a free-form Body is sent,
 *               which works in the sandbox and inside an open 24h session but not for production sends.)
 *  - TWILIO_API_BASE_URL (optional, tests only)
 */
export class TwilioProvider implements MessageChannelProvider {
  readonly name = "twilio";

  isConfigured(channel: MessageChannel): boolean {
    if (!process.env.TWILIO_ACCOUNT_SID || !process.env.TWILIO_AUTH_TOKEN) return false;
    if (channel === "sms") {
      return Boolean(process.env.TWILIO_SMS_FROM || process.env.TWILIO_MESSAGING_SERVICE_SID);
    }
    return Boolean(process.env.TWILIO_WHATSAPP_FROM);
  }

  async sendInvite(message: InviteMessage): Promise<SendResult> {
    if (!this.isConfigured("sms")) throw new MessageDeliveryError(this.name, "not configured for sms");
    const form = new URLSearchParams();
    form.set("To", message.to);
    if (process.env.TWILIO_MESSAGING_SERVICE_SID) {
      form.set("MessagingServiceSid", process.env.TWILIO_MESSAGING_SERVICE_SID);
    } else {
      form.set("From", process.env.TWILIO_SMS_FROM as string);
    }
    form.set("Body", renderInviteText(message));
    return this.post(form);
  }

  async sendAuthCode(message: AuthCodeMessage): Promise<SendResult> {
    if (!this.isConfigured(message.channel)) {
      throw new MessageDeliveryError(this.name, `not configured for ${message.channel}`);
    }

    const form = new URLSearchParams();

    if (message.channel === "whatsapp") {
      form.set("To", `whatsapp:${message.to}`);
      form.set("From", process.env.TWILIO_WHATSAPP_FROM as string);
      const contentSid = process.env.TWILIO_WHATSAPP_CONTENT_SID;
      if (contentSid) {
        form.set("ContentSid", contentSid);
        form.set("ContentVariables", JSON.stringify({ "1": message.code }));
      } else {
        form.set("Body", renderAuthCodeText(message.code, message.ttlMinutes));
      }
    } else {
      form.set("To", message.to);
      if (process.env.TWILIO_MESSAGING_SERVICE_SID) {
        form.set("MessagingServiceSid", process.env.TWILIO_MESSAGING_SERVICE_SID);
      } else {
        form.set("From", process.env.TWILIO_SMS_FROM as string);
      }
      form.set("Body", renderAuthCodeText(message.code, message.ttlMinutes));
    }
    return this.post(form);
  }

  private async post(form: URLSearchParams): Promise<SendResult> {
    const sid = process.env.TWILIO_ACCOUNT_SID as string;
    const token = process.env.TWILIO_AUTH_TOKEN as string;
    const baseUrl = process.env.TWILIO_API_BASE_URL || "https://api.twilio.com";
    let response: Response;
    try {
      response = await fetch(`${baseUrl}/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
        method: "POST",
        headers: {
          Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: form,
        signal: AbortSignal.timeout(MESSAGE_REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw new MessageDeliveryError(this.name, err instanceof Error ? err.message : "network error");
    }

    if (!response.ok) {
      const body = (await response.json().catch(() => undefined)) as TwilioErrorBody | undefined;
      const detail = body?.message ? `${body.code ?? response.status}: ${body.message}` : `HTTP ${response.status}`;
      throw new MessageDeliveryError(this.name, detail);
    }
    const body = (await response.json().catch(() => undefined)) as TwilioMessageBody | undefined;
    return { messageId: body?.sid };
  }
}
