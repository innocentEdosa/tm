import type { Pool } from "pg";
import type { AiProvider, ChatInput, ChatResult, ChatChunk } from "./ai-provider";
import { AnthropicProvider } from "./anthropic-provider";
import { OpenAiProvider } from "./openai-provider";
import { estimateInputTokens } from "../usage/estimate-tokens";
import { reserveTokens, reconcileUsage, releaseReservation, newOperationId } from "../usage/reservation";

const CHAT_TIMEOUT_MS = 30000;

/** Output-token budget a reservation assumes when the caller doesn't set `ChatInput.maxTokens`
 * itself — a ceiling for the pre-call admission estimate only; it never changes what's actually
 * sent to the provider (a caller that wants a real cap already sets `maxTokens`). */
const DEFAULT_MAX_TOKENS_CEILING = 4096;

/**
 * AI Usage Foundation — the tenant/feature/operation context every `invokeAi`/`invokeAiStream`
 * call now requires, so a call site structurally cannot reach a provider without it (no parallel
 * "invokeAiWithQuota" wrapper sits next to an unguarded original — this file's exports themselves
 * changed shape, forcing every one of this codebase's 7 call sites, including a tool's own nested
 * call in `ai/tools/forms.ts`, through the same reservation/reconciliation path).
 */
export interface AiUsageContext {
  tenantId: string;
  /** See `packages/types`' `AI_USAGE_FEATURES` for the known taxonomy — a plain string here (not
   * that package's type) so this backend-only module has no dependency on the shared types package;
   * callers should still use one of those literals. */
  feature: string;
  userId?: string;
  /** One per physical `invokeAi`/`invokeAiStream` call — defaults to a fresh id if omitted. */
  operationId?: string;
  /** Shared across every call belonging to one user-triggered multi-call operation (e.g. an AI
   * course draft's outline + each lesson call all pass the draft's own id here). Left undefined for
   * a standalone, single-call feature. */
  workflowId?: string;
  /** The same pool `db/with-tenant-connection.ts`'s `withTenantConnection` takes — a request
   * handler passes `request.server.pg.pool`; a background job passes whatever `Pool` it already
   * holds (e.g. `course-draft/jobs.ts`'s `JobRuntime.pool`). The reserve/reconcile steps run in
   * their own short transaction against this pool, deliberately never nested in a caller's own
   * (possibly long-lived) transaction — see `ai/usage/reservation.ts`'s own doc comment. */
  pool: Pool;
}

function activeProviderName(): string {
  return process.env.AI_PROVIDER === "openai" ? "openai" : "anthropic";
}

function activeModelName(): string {
  return process.env.AI_PROVIDER_MODEL ?? "";
}

/** The provider/model a call made right now would be recorded (and priced) under — used by estimates
 * that need the same price lookup a real reservation would use. */
export function activeAiModelInfo(): { provider: string; model: string } {
  return { provider: activeProviderName(), model: activeModelName() };
}

/** `AI_PROVIDER` picks which `AiProvider` implementation is active — "anthropic" (default, for
 * unset/unrecognized values) or "openai". Both read credentials/model from the same
 * `AI_PROVIDER_API_KEY`/`AI_PROVIDER_MODEL` vars since only one provider is ever active at a time;
 * see apps/api/.env.example. */
function createProvider(): AiProvider {
  return process.env.AI_PROVIDER === "openai" ? new OpenAiProvider() : new AnthropicProvider();
}

let activeProvider: AiProvider = createProvider();

/** Test-only seam, same shape as `mail/send-mail.ts`'s `__setMailSenderForTesting` — lets tests
 * install a fake `AiProvider` to prove the wrapper guarantees below hold independent of which
 * provider is active, without making a real network call in the test suite. */
export function __setAiProviderForTesting(provider: AiProvider): void {
  activeProvider = provider;
}

export class AiNotConfiguredError extends Error {
  constructor() {
    super("AI is not configured — set AI_PROVIDER_API_KEY.");
    this.name = "AiNotConfiguredError";
  }
}

export class AiProviderError extends Error {
  constructor(cause: unknown) {
    super(`AI provider request failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "AiProviderError";
  }
}

export class AiTimeoutError extends Error {
  constructor(ms: number) {
    super(`AI provider request timed out after ${ms}ms`);
    this.name = "AiTimeoutError";
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new AiTimeoutError(ms)), ms);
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
 * The single place bounded-timeout and provider-error-wrapping guarantees live for a non-streaming
 * chat call — enforced once, around whichever `AiProvider` is active, mirroring
 * `mail/send-mail.ts`'s `sendMail()`. Unlike email, an AI request is synchronously awaited by the
 * user asking a question — there is no safe "skip and move on" here, so an unconfigured provider
 * throws `AiNotConfiguredError` rather than silently no-op-ing; the caller (`ai/routes.ts`) is
 * responsible for turning that into a clear user-facing error, not a fake empty response.
 */
export async function invokeAi(input: ChatInput, usage: AiUsageContext, options?: { timeoutMs?: number }): Promise<ChatResult> {
  if (!activeProvider.isConfigured()) {
    throw new AiNotConfiguredError();
  }

  const operationId = usage.operationId ?? newOperationId();
  const estimatedInputTokens = estimateInputTokens(input.messages);
  const reservedTokens = estimatedInputTokens + (input.maxTokens ?? DEFAULT_MAX_TOKENS_CEILING);
  const { reservationId } = await reserveTokens({
    pool: usage.pool,
    tenantId: usage.tenantId,
    feature: usage.feature,
    operationId,
    workflowId: usage.workflowId,
    userId: usage.userId,
    estimatedInputTokens,
    reservedTokens,
    provider: activeProviderName(),
    model: activeModelName(),
  });

  const timeoutMs = options?.timeoutMs ?? CHAT_TIMEOUT_MS;
  let result: ChatResult;
  try {
    result = await withTimeout(activeProvider.chat(input), timeoutMs);
  } catch (err) {
    if (err instanceof AiTimeoutError) {
      // `withTimeout` only raced ahead of the real provider promise — it isn't cancelled, and may
      // still complete (and have consumed real tokens) after we've stopped waiting. Leave the
      // reservation `'reserved'` rather than guessing; the stale-reservation sweep
      // (`ai/usage/usage-period.ts`) resolves it once enough time has passed to safely assume
      // otherwise (spec: "do not automatically release a reservation when the provider may still
      // be processing").
      throw err;
    }
    // A genuine provider rejection (bad request, auth failure, network error) — nothing was
    // generated, so it's safe to give the reservation back immediately.
    await releaseReservation(usage.pool, usage.tenantId, reservationId);
    throw new AiProviderError(err);
  }

  await reconcileUsage(usage.pool, usage.tenantId, reservationId, result.usage);
  return result;
}

/** Streaming counterpart — no timeout wrapper (a stream's lifetime is the caller's to bound, e.g.
 * via request abort), but the same not-configured guarantee, and the same reserve-before/reconcile-
 * on-"done" accounting. If the caller's own iteration stops before a `"done"` chunk ever arrives
 * (client disconnect, an early `break`), the reservation is deliberately left `'reserved'` — actual
 * consumption up to that point is genuinely unknown, not zero — for the stale-reservation sweep to
 * resolve later, same reasoning as `invokeAi`'s timeout branch above. */
export async function* invokeAiStream(input: ChatInput, usage: AiUsageContext): AsyncGenerator<ChatChunk> {
  if (!activeProvider.isConfigured()) {
    throw new AiNotConfiguredError();
  }

  const operationId = usage.operationId ?? newOperationId();
  const estimatedInputTokens = estimateInputTokens(input.messages);
  const reservedTokens = estimatedInputTokens + (input.maxTokens ?? DEFAULT_MAX_TOKENS_CEILING);
  const { reservationId } = await reserveTokens({
    pool: usage.pool,
    tenantId: usage.tenantId,
    feature: usage.feature,
    operationId,
    workflowId: usage.workflowId,
    userId: usage.userId,
    estimatedInputTokens,
    reservedTokens,
    provider: activeProviderName(),
    model: activeModelName(),
  });

  for await (const chunk of activeProvider.streamChat(input)) {
    yield chunk;
    if (chunk.type === "done") {
      await reconcileUsage(usage.pool, usage.tenantId, reservationId, chunk.usage);
    }
  }
}
