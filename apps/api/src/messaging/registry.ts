import { MockMessagingProvider } from "./mock-provider";
import { TermiiProvider } from "./termii-provider";
import { TwilioProvider } from "./twilio-provider";
import { ZohoCpaasProvider } from "./zoho-cpaas-provider";
import {
  MessageDeliveryError,
  MessagingUnavailableError,
  type AuthCodeMessage,
  type InviteMessage,
  type MessageChannel,
  type MessageChannelProvider,
  type SendResult,
} from "./types";

/** Provider factories by `SMS_PROVIDER` / `WHATSAPP_PROVIDER` value. Adding a vendor = one entry here
 * plus its adapter file; nothing in `tenant-auth/` changes. */
const FACTORIES: Record<string, () => MessageChannelProvider> = {
  mock: () => new MockMessagingProvider(),
  twilio: () => new TwilioProvider(),
  termii: () => new TermiiProvider(),
  zoho: () => new ZohoCpaasProvider(),
};

let overrides: Partial<Record<MessageChannel, MessageChannelProvider | null>> = {};

/** Test seam (same idea as `__setMailSenderForTesting`) — never called outside tests. */
export function __setMessagingProviderForTesting(channel: MessageChannel, provider: MessageChannelProvider | null): void {
  overrides[channel] = provider;
}

export function __resetMessagingProvidersForTesting(): void {
  overrides = {};
}

function envProviderName(channel: MessageChannel): string {
  const raw = channel === "sms" ? process.env.SMS_PROVIDER : process.env.WHATSAPP_PROVIDER;
  return (raw ?? "").trim().toLowerCase();
}

/** WhatsApp is hidden everywhere (settings, login, send) until `WHATSAPP_ENABLED=true`, so it can be
 * built and sandbox-tested before the Meta Business account is approved. SMS is always eligible. */
export function isChannelEnabled(channel: MessageChannel): boolean {
  return channel === "sms" || process.env.WHATSAPP_ENABLED === "true";
}

function resolveProvider(channel: MessageChannel): MessageChannelProvider | null {
  if (overrides[channel] !== undefined) return overrides[channel] ?? null;
  const factory = FACTORIES[envProviderName(channel)];
  return factory ? factory() : null;
}

/** True only when the channel is enabled AND a provider with usable credentials is selected. Used by
 * the settings route (admins can't enable phone codes on a dead channel) and the login page. */
export function isChannelAvailable(channel: MessageChannel): boolean {
  if (!isChannelEnabled(channel)) return false;
  return resolveProvider(channel)?.isConfigured(channel) ?? false;
}

export function availableChannels(): MessageChannel[] {
  return (["sms", "whatsapp"] as const).filter(isChannelAvailable);
}

/** Sends an auth code. Throws `MessagingUnavailableError` (→ 503) when nothing usable is configured
 * and `MessageDeliveryError` when the provider fails — a success return always means the provider
 * accepted the message. */
export async function sendAuthCode(message: AuthCodeMessage): Promise<SendResult> {
  if (!isChannelEnabled(message.channel)) {
    throw new MessagingUnavailableError(message.channel, "channel is disabled");
  }
  const provider = resolveProvider(message.channel);
  if (!provider) {
    throw new MessagingUnavailableError(message.channel, "no provider selected");
  }
  if (!provider.isConfigured(message.channel)) {
    throw new MessagingUnavailableError(message.channel, `${provider.name} is not configured or not permitted here`);
  }
  try {
    return await provider.sendAuthCode(message);
  } catch (err) {
    if (err instanceof MessageDeliveryError || err instanceof MessagingUnavailableError) throw err;
    throw new MessageDeliveryError(provider.name, err instanceof Error ? err.message : "unknown error");
  }
}

/** Sends the "you were added, verify your number and set your password" SMS. Same failure contract as
 * `sendAuthCode`; a provider that can't send free-form text (Zoho) is reported as unavailable. */
export async function sendInviteMessage(message: InviteMessage): Promise<SendResult> {
  if (!isChannelEnabled(message.channel)) throw new MessagingUnavailableError(message.channel, "channel is disabled");
  const provider = resolveProvider(message.channel);
  if (!provider) throw new MessagingUnavailableError(message.channel, "no provider selected");
  if (!provider.isConfigured(message.channel) || !provider.sendInvite) {
    throw new MessagingUnavailableError(message.channel, `${provider.name} can't send invitation messages`);
  }
  try {
    return await provider.sendInvite(message);
  } catch (err) {
    if (err instanceof MessageDeliveryError || err instanceof MessagingUnavailableError) throw err;
    throw new MessageDeliveryError(provider.name, err instanceof Error ? err.message : "unknown error");
  }
}

/** True when an invitation SMS could actually be delivered right now. */
export function canSendInvite(): boolean {
  if (!isChannelAvailable("sms")) return false;
  const provider = resolveProvider("sms");
  return Boolean(provider?.sendInvite);
}
