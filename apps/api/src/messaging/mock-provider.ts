import {
  MessageDeliveryError,
  renderInviteText,
  type AuthCodeMessage,
  type InviteMessage,
  type MessageChannel,
  type MessageChannelProvider,
  type SendResult,
} from "./types";

/** Variables the hosting platforms set themselves — present on Railway/Heroku regardless of NODE_ENV,
 * so they can't be "forgotten" the way NODE_ENV can. */
const PLATFORM_MARKERS = ["RAILWAY_ENVIRONMENT", "RAILWAY_ENVIRONMENT_NAME", "RAILWAY_PROJECT_ID", "DYNO"];

/** The mock may only run when explicitly opted in AND no hosting-platform marker is present. Never
 * reads NODE_ENV (unreliable on the deployment targets). */
export function isMockMessagingAllowed(): boolean {
  if (process.env.ALLOW_MOCK_MESSAGING !== "true") return false;
  return !PLATFORM_MARKERS.some((name) => Boolean(process.env[name]));
}

export interface MockSentMessage extends AuthCodeMessage {
  sentAt: Date;
}

const outbox: MockSentMessage[] = [];

/** Test/dev helper — the only way the plaintext code is ever observable. */
export function getMockOutbox(): readonly MockSentMessage[] {
  return outbox;
}

export interface MockSentInvite extends InviteMessage {
  sentAt: Date;
}

const inviteOutbox: MockSentInvite[] = [];

export function getMockInviteOutbox(): readonly MockSentInvite[] {
  return inviteOutbox;
}

export function clearMockOutbox(): void {
  outbox.length = 0;
  inviteOutbox.length = 0;
}

export class MockMessagingProvider implements MessageChannelProvider {
  readonly name = "mock";

  isConfigured(_channel: MessageChannel): boolean {
    return isMockMessagingAllowed();
  }

  async sendAuthCode(message: AuthCodeMessage): Promise<SendResult> {
    if (!isMockMessagingAllowed()) {
      throw new MessageDeliveryError(this.name, "mock messaging is not allowed in this environment");
    }
    outbox.push({ ...message, sentAt: new Date() });
    console.info(`[mock-messaging] ${message.channel} code ${message.code} → ${message.to}`);
    return { messageId: `mock-${outbox.length}` };
  }

  async sendInvite(message: InviteMessage): Promise<SendResult> {
    if (!isMockMessagingAllowed()) {
      throw new MessageDeliveryError(this.name, "mock messaging is not allowed in this environment");
    }
    inviteOutbox.push({ ...message, sentAt: new Date() });
    console.info(`[mock-messaging] invite → ${message.to}: ${renderInviteText(message)}`);
    return { messageId: `mock-invite-${inviteOutbox.length}` };
  }
}
