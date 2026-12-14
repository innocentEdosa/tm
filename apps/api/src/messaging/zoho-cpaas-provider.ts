import {
  MESSAGE_REQUEST_TIMEOUT_MS,
  MessageDeliveryError,
  type AuthCodeMessage,
  type MessageChannel,
  type MessageChannelProvider,
  type SendResult,
} from "./types";

/** Zoho data-center → API host. SMS is only offered in `IN`; WhatsApp in US/IN/EU/AU/JP (per the
 * official `zohocpaas` SDK, v1.0.2). */
const API_HOSTS: Record<string, string> = {
  US: "https://zeptomail.zoho.com",
  IN: "https://zeptomail.zoho.in",
  EU: "https://zeptomail.zoho.eu",
  AU: "https://zeptomail.zoho.com.au",
  JP: "https://zeptomail.zoho.jp",
};
const SMS_DATA_CENTERS = ["IN"];
const WHATSAPP_DATA_CENTERS = ["US", "IN", "EU", "AU", "JP"];

interface ZohoResponse {
  message?: string;
  error?: { message?: string; code?: string };
  data?: unknown;
  request_id?: string;
}

/**
 * Zoho CPaaS adapter (plain REST, mirrors the official `zohocpaas` SDK's request shape). Both
 * channels are template-based: the template (and, for SMS, the sender id) must be created and
 * approved in Zoho first.
 *
 * Env:
 *  - ZOHO_CPAAS_API_KEY                                   (raw key or `Zoho-enczapikey <key>`)
 *  - SMS:      ZOHO_CPAAS_SMS_SENDER_KEY, ZOHO_CPAAS_SMS_TEMPLATE_ALIAS (default `auth-code`),
 *              ZOHO_CPAAS_SMS_DATA_CENTER (default `IN`)
 *  - WhatsApp: ZOHO_CPAAS_WHATSAPP_FROM, ZOHO_CPAAS_WHATSAPP_TEMPLATE_ALIAS (default `auth-code`),
 *              ZOHO_CPAAS_WHATSAPP_DATA_CENTER (default `US`)
 *  - Template variables are named `otp` and `minutes` by default — override with
 *    ZOHO_CPAAS_CODE_VARIABLE / ZOHO_CPAAS_MINUTES_VARIABLE if the approved template uses other names.
 *  - ZOHO_CPAAS_API_BASE_URL (optional, tests only)
 */
export class ZohoCpaasProvider implements MessageChannelProvider {
  readonly name = "zoho";

  isConfigured(channel: MessageChannel): boolean {
    if (!process.env.ZOHO_CPAAS_API_KEY) return false;
    if (channel === "sms") {
      return Boolean(process.env.ZOHO_CPAAS_SMS_SENDER_KEY) && SMS_DATA_CENTERS.includes(this.dataCenter("sms"));
    }
    return Boolean(process.env.ZOHO_CPAAS_WHATSAPP_FROM) && WHATSAPP_DATA_CENTERS.includes(this.dataCenter("whatsapp"));
  }

  private dataCenter(channel: MessageChannel): string {
    const raw =
      channel === "sms" ? process.env.ZOHO_CPAAS_SMS_DATA_CENTER || "IN" : process.env.ZOHO_CPAAS_WHATSAPP_DATA_CENTER || "US";
    return raw.trim().toUpperCase();
  }

  async sendAuthCode(message: AuthCodeMessage): Promise<SendResult> {
    if (!this.isConfigured(message.channel)) {
      throw new MessageDeliveryError(this.name, `not configured for ${message.channel}`);
    }

    const baseUrl = process.env.ZOHO_CPAAS_API_BASE_URL || API_HOSTS[this.dataCenter(message.channel)];
    const rawKey = (process.env.ZOHO_CPAAS_API_KEY as string).trim().replace(/^Zoho-enczapikey\s+/i, "");
    const mergeInfo = {
      [process.env.ZOHO_CPAAS_CODE_VARIABLE || "otp"]: message.code,
      [process.env.ZOHO_CPAAS_MINUTES_VARIABLE || "minutes"]: String(message.ttlMinutes),
    };

    const isSms = message.channel === "sms";
    const url = `${baseUrl}/v1.1/${isSms ? "sms" : "whatsapp"}`;
    const alias =
      (isSms ? process.env.ZOHO_CPAAS_SMS_TEMPLATE_ALIAS : process.env.ZOHO_CPAAS_WHATSAPP_TEMPLATE_ALIAS) || "auth-code";
    const body = isSms
      ? {
          sender_key: process.env.ZOHO_CPAAS_SMS_SENDER_KEY,
          to: [{ mobile_no: message.to }],
          template_alias: alias,
          merge_info: mergeInfo,
        }
      : {
          from: process.env.ZOHO_CPAAS_WHATSAPP_FROM,
          to: message.to,
          template_alias: alias,
          merge_info: mergeInfo,
        };

    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Zoho-enczapikey ${rawKey}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(MESSAGE_REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw new MessageDeliveryError(this.name, err instanceof Error ? err.message : "network error");
    }

    const payload = (await response.json().catch(() => undefined)) as ZohoResponse | undefined;
    if (!response.ok) {
      throw new MessageDeliveryError(this.name, payload?.error?.message ?? payload?.message ?? `HTTP ${response.status}`);
    }
    return { messageId: payload?.request_id };
  }
}
