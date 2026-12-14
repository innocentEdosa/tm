import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TwilioProvider } from "../../src/messaging/twilio-provider";
import { TermiiProvider } from "../../src/messaging/termii-provider";
import { ZohoCpaasProvider } from "../../src/messaging/zoho-cpaas-provider";
import { MockMessagingProvider, clearMockOutbox, getMockOutbox, isMockMessagingAllowed } from "../../src/messaging/mock-provider";
import {
  __resetMessagingProvidersForTesting,
  __setMessagingProviderForTesting,
  availableChannels,
  isChannelAvailable,
  sendAuthCode,
} from "../../src/messaging/registry";
import { MessageDeliveryError, MessagingUnavailableError } from "../../src/messaging/types";

const ENV_KEYS = [
  "SMS_PROVIDER",
  "WHATSAPP_PROVIDER",
  "WHATSAPP_ENABLED",
  "ALLOW_MOCK_MESSAGING",
  "RAILWAY_ENVIRONMENT",
  "RAILWAY_ENVIRONMENT_NAME",
  "RAILWAY_PROJECT_ID",
  "DYNO",
  "TWILIO_ACCOUNT_SID",
  "TWILIO_AUTH_TOKEN",
  "TWILIO_SMS_FROM",
  "TWILIO_MESSAGING_SERVICE_SID",
  "TWILIO_WHATSAPP_FROM",
  "TWILIO_WHATSAPP_CONTENT_SID",
  "TERMII_API_KEY",
  "TERMII_SENDER_ID",
  "TERMII_SMS_CHANNEL",
  "TERMII_API_BASE_URL",
  "ZOHO_CPAAS_API_KEY",
  "ZOHO_CPAAS_SMS_SENDER_KEY",
  "ZOHO_CPAAS_SMS_TEMPLATE_ALIAS",
  "ZOHO_CPAAS_SMS_DATA_CENTER",
  "ZOHO_CPAAS_WHATSAPP_FROM",
  "ZOHO_CPAAS_WHATSAPP_DATA_CENTER",
];

const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  clearMockOutbox();
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  __resetMessagingProvidersForTesting();
  vi.unstubAllGlobals();
});

function stubFetch(status: number, body: unknown) {
  const fn = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", fn);
  return fn;
}

describe("TwilioProvider", () => {
  function configureSms() {
    process.env.TWILIO_ACCOUNT_SID = "ACtest";
    process.env.TWILIO_AUTH_TOKEN = "secret";
    process.env.TWILIO_SMS_FROM = "+15550001111";
  }

  it("sends SMS as a form POST with basic auth", async () => {
    configureSms();
    const fetchFn = stubFetch(201, { sid: "SM123" });
    const result = await new TwilioProvider().sendAuthCode({ channel: "sms", to: "+2348012345678", code: "123456", ttlMinutes: 5 });
    expect(result.messageId).toBe("SM123");
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.twilio.com/2010-04-01/Accounts/ACtest/Messages.json");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Basic ${Buffer.from("ACtest:secret").toString("base64")}`);
    const form = init.body as URLSearchParams;
    expect(form.get("To")).toBe("+2348012345678");
    expect(form.get("From")).toBe("+15550001111");
    expect(form.get("Body")).toContain("123456");
  });

  it("prefers a messaging service over a From number", async () => {
    configureSms();
    process.env.TWILIO_MESSAGING_SERVICE_SID = "MG1";
    const fetchFn = stubFetch(201, { sid: "SM1" });
    await new TwilioProvider().sendAuthCode({ channel: "sms", to: "+2348012345678", code: "111111", ttlMinutes: 5 });
    const form = (fetchFn.mock.calls[0] as unknown as [string, RequestInit])[1].body as URLSearchParams;
    expect(form.get("MessagingServiceSid")).toBe("MG1");
    expect(form.has("From")).toBe(false);
  });

  it("sends WhatsApp with whatsapp: prefixes — free-form body for the sandbox", async () => {
    configureSms();
    process.env.TWILIO_WHATSAPP_FROM = "whatsapp:+14155238886";
    const fetchFn = stubFetch(201, { sid: "SM2" });
    await new TwilioProvider().sendAuthCode({ channel: "whatsapp", to: "+2348012345678", code: "654321", ttlMinutes: 5 });
    const form = (fetchFn.mock.calls[0] as unknown as [string, RequestInit])[1].body as URLSearchParams;
    expect(form.get("To")).toBe("whatsapp:+2348012345678");
    expect(form.get("From")).toBe("whatsapp:+14155238886");
    expect(form.get("Body")).toContain("654321");
  });

  it("sends WhatsApp through an approved content template when TWILIO_WHATSAPP_CONTENT_SID is set", async () => {
    configureSms();
    process.env.TWILIO_WHATSAPP_FROM = "whatsapp:+14155238886";
    process.env.TWILIO_WHATSAPP_CONTENT_SID = "HX999";
    const fetchFn = stubFetch(201, { sid: "SM3" });
    await new TwilioProvider().sendAuthCode({ channel: "whatsapp", to: "+2348012345678", code: "654321", ttlMinutes: 5 });
    const form = (fetchFn.mock.calls[0] as unknown as [string, RequestInit])[1].body as URLSearchParams;
    expect(form.get("ContentSid")).toBe("HX999");
    expect(form.get("ContentVariables")).toBe(JSON.stringify({ "1": "654321" }));
    expect(form.has("Body")).toBe(false);
  });

  it("throws a delivery error that never contains the code", async () => {
    configureSms();
    stubFetch(400, { code: 21211, message: "Invalid 'To' Phone Number" });
    const err = await new TwilioProvider()
      .sendAuthCode({ channel: "sms", to: "+1", code: "987654", ttlMinutes: 5 })
      .catch((e) => e);
    expect(err).toBeInstanceOf(MessageDeliveryError);
    expect(String(err.message)).toContain("21211");
    expect(String(err.message)).not.toContain("987654");
  });

  it("reports unconfigured channels", () => {
    expect(new TwilioProvider().isConfigured("sms")).toBe(false);
    configureSms();
    expect(new TwilioProvider().isConfigured("sms")).toBe(true);
    expect(new TwilioProvider().isConfigured("whatsapp")).toBe(false);
  });
});

describe("TermiiProvider", () => {
  beforeEach(() => {
    process.env.TERMII_API_KEY = "tk_test";
    process.env.TERMII_SENDER_ID = "Glacier";
  });

  it("posts JSON with the number stripped of '+' and the dnd route by default", async () => {
    const fetchMock = stubFetch(200, { message_id: "m-1", message: "Successfully Sent" });
    const result = await new TermiiProvider().sendAuthCode({ channel: "sms", to: "+2348012345678", code: "123456", ttlMinutes: 10 });
    expect(result.messageId).toBe("m-1");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.ng.termii.com/api/sms/send");
    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({ api_key: "tk_test", to: "2348012345678", from: "Glacier", type: "plain", channel: "dnd" });
    expect(body.sms).toContain("123456");
  });

  it("uses the generic route and a custom base URL when configured", async () => {
    process.env.TERMII_SMS_CHANNEL = "generic";
    process.env.TERMII_API_BASE_URL = "https://v3.api.termii.com/";
    const fetchMock = stubFetch(200, { message_id: "m-2" });
    await new TermiiProvider().sendAuthCode({ channel: "sms", to: "+2348012345678", code: "123456", ttlMinutes: 10 });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://v3.api.termii.com/api/sms/send");
    expect(JSON.parse(init.body as string).channel).toBe("generic");
  });

  it("surfaces Termii's error without the code, and rejects a 200 with no message id", async () => {
    stubFetch(400, { message: "Invalid sender id" });
    const err = await new TermiiProvider()
      .sendAuthCode({ channel: "sms", to: "+2348012345678", code: "987654", ttlMinutes: 10 })
      .catch((e) => e);
    expect(err).toBeInstanceOf(MessageDeliveryError);
    expect(String(err.message)).toContain("Invalid sender id");
    expect(String(err.message)).not.toContain("987654");

    stubFetch(200, { message: "ok but nothing queued" });
    await expect(
      new TermiiProvider().sendAuthCode({ channel: "sms", to: "+2348012345678", code: "987654", ttlMinutes: 10 }),
    ).rejects.toBeInstanceOf(MessageDeliveryError);
  });

  it("is SMS only and needs both key and sender id", () => {
    const p = new TermiiProvider();
    expect(p.isConfigured("sms")).toBe(true);
    expect(p.isConfigured("whatsapp")).toBe(false);
    delete process.env.TERMII_SENDER_ID;
    expect(p.isConfigured("sms")).toBe(false);
  });
});

describe("ZohoCpaasProvider", () => {
  function configureSms() {
    process.env.ZOHO_CPAAS_API_KEY = "Zoho-enczapikey abc123";
    process.env.ZOHO_CPAAS_SMS_SENDER_KEY = "sender-key";
  }

  it("posts the template + merge_info to the SMS endpoint", async () => {
    configureSms();
    const fetchFn = stubFetch(200, { request_id: "req-1" });
    const result = await new ZohoCpaasProvider().sendAuthCode({ channel: "sms", to: "+919876543210", code: "123456", ttlMinutes: 5 });
    expect(result.messageId).toBe("req-1");
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://zeptomail.zoho.in/v1.1/sms");
    expect((init.headers as Record<string, string>).Authorization).toBe("Zoho-enczapikey abc123");
    expect(JSON.parse(init.body as string)).toEqual({
      sender_key: "sender-key",
      to: [{ mobile_no: "+919876543210" }],
      template_alias: "auth-code",
      merge_info: { otp: "123456", minutes: "5" },
    });
  });

  it("does not offer SMS outside the India data center", () => {
    configureSms();
    process.env.ZOHO_CPAAS_SMS_DATA_CENTER = "US";
    expect(new ZohoCpaasProvider().isConfigured("sms")).toBe(false);
  });

  it("posts WhatsApp to the whatsapp endpoint", async () => {
    configureSms();
    process.env.ZOHO_CPAAS_WHATSAPP_FROM = "+15551230000";
    const fetchFn = stubFetch(200, {});
    await new ZohoCpaasProvider().sendAuthCode({ channel: "whatsapp", to: "+2348012345678", code: "222222", ttlMinutes: 5 });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://zeptomail.zoho.com/v1.1/whatsapp");
    expect(JSON.parse(init.body as string)).toMatchObject({ from: "+15551230000", to: "+2348012345678", template_alias: "auth-code" });
  });

  it("surfaces Zoho's error message without the code", async () => {
    configureSms();
    stubFetch(400, { error: { message: "Template not approved" } });
    const err = await new ZohoCpaasProvider()
      .sendAuthCode({ channel: "sms", to: "+919876543210", code: "135790", ttlMinutes: 5 })
      .catch((e) => e);
    expect(err).toBeInstanceOf(MessageDeliveryError);
    expect(String(err.message)).toContain("Template not approved");
    expect(String(err.message)).not.toContain("135790");
  });
});

describe("mock provider guard", () => {
  it("is off by default and never reads NODE_ENV", () => {
    expect(isMockMessagingAllowed()).toBe(false);
    process.env.ALLOW_MOCK_MESSAGING = "true";
    expect(isMockMessagingAllowed()).toBe(true);
  });

  it.each(["RAILWAY_ENVIRONMENT", "RAILWAY_PROJECT_ID", "DYNO"])("refuses to send when %s is present", async (marker) => {
    process.env.ALLOW_MOCK_MESSAGING = "true";
    process.env[marker] = "production";
    expect(isMockMessagingAllowed()).toBe(false);
    await expect(
      new MockMessagingProvider().sendAuthCode({ channel: "sms", to: "+2348012345678", code: "123456", ttlMinutes: 5 }),
    ).rejects.toBeInstanceOf(MessageDeliveryError);
    expect(getMockOutbox()).toHaveLength(0);
  });

  it("records messages in the outbox when allowed", async () => {
    process.env.ALLOW_MOCK_MESSAGING = "true";
    vi.spyOn(console, "info").mockImplementation(() => {});
    await new MockMessagingProvider().sendAuthCode({ channel: "sms", to: "+2348012345678", code: "123456", ttlMinutes: 5 });
    expect(getMockOutbox()[0]).toMatchObject({ to: "+2348012345678", code: "123456" });
  });
});

describe("registry", () => {
  it("is unavailable with no provider selected (503, never a silent success)", async () => {
    expect(isChannelAvailable("sms")).toBe(false);
    await expect(sendAuthCode({ channel: "sms", to: "+2348012345678", code: "123456", ttlMinutes: 5 })).rejects.toBeInstanceOf(
      MessagingUnavailableError,
    );
  });

  it("selects the provider from SMS_PROVIDER", () => {
    process.env.SMS_PROVIDER = "twilio";
    expect(isChannelAvailable("sms")).toBe(false); // selected, but no credentials
    process.env.TWILIO_ACCOUNT_SID = "AC1";
    process.env.TWILIO_AUTH_TOKEN = "t";
    process.env.TWILIO_SMS_FROM = "+15550001111";
    expect(isChannelAvailable("sms")).toBe(true);
    expect(availableChannels()).toEqual(["sms"]);
  });

  it("hides WhatsApp until WHATSAPP_ENABLED=true even when a provider is configured", async () => {
    process.env.WHATSAPP_PROVIDER = "mock";
    process.env.ALLOW_MOCK_MESSAGING = "true";
    expect(isChannelAvailable("whatsapp")).toBe(false);
    await expect(sendAuthCode({ channel: "whatsapp", to: "+2348012345678", code: "123456", ttlMinutes: 5 })).rejects.toBeInstanceOf(
      MessagingUnavailableError,
    );
    process.env.WHATSAPP_ENABLED = "true";
    expect(isChannelAvailable("whatsapp")).toBe(true);
  });

  it("wraps unexpected adapter errors as delivery errors", async () => {
    __setMessagingProviderForTesting("sms", {
      name: "broken",
      isConfigured: () => true,
      sendAuthCode: async () => {
        throw new Error("boom");
      },
    });
    await expect(sendAuthCode({ channel: "sms", to: "+2348012345678", code: "123456", ttlMinutes: 5 })).rejects.toBeInstanceOf(
      MessageDeliveryError,
    );
  });
});
