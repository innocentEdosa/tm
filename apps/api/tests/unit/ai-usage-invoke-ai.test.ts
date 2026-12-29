import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { seedTenant } from "../helpers/fixtures";
import { withTenantDb, getTestPool, closeTestPool } from "../helpers/pg";
import { invokeAi, invokeAiStream, __setAiProviderForTesting, AiProviderError } from "../../src/ai/provider/invoke-ai";
import type { AiProvider, ChatChunk, ChatInput, ChatResult } from "../../src/ai/provider/ai-provider";
import { NotConfiguredProvider, usage } from "../helpers/scripted-ai-provider";
import { aiTokenReservations } from "../../src/db/schema/ai-usage";

/**
 * AI Usage Foundation — `invokeAi`/`invokeAiStream` (`ai/provider/invoke-ai.ts`) now require an
 * `AiUsageContext` and wrap every call with reserve-before/reconcile-or-release-after. These tests
 * exercise that wrapper directly (not through any HTTP route), using small local fake providers —
 * `ScriptedProvider` (tests/helpers/scripted-ai-provider.ts) only implements `chat()`, not
 * `streamChat()`, so the streaming-interruption case needs its own fake here.
 */

class FixedUsageProvider implements AiProvider {
  constructor(private readonly result: ChatResult) {}
  isConfigured() {
    return true;
  }
  async chat(): Promise<ChatResult> {
    return this.result;
  }
  // eslint-disable-next-line require-yield
  async *streamChat(): AsyncIterable<ChatChunk> {
    throw new Error("not exercised");
  }
}

class RejectingProvider implements AiProvider {
  isConfigured() {
    return true;
  }
  async chat(): Promise<ChatResult> {
    throw new Error("simulated provider failure");
  }
  // eslint-disable-next-line require-yield
  async *streamChat(): AsyncIterable<ChatChunk> {
    throw new Error("not exercised");
  }
}

/** Yields two text chunks, then waits forever before the real `"done"` chunk would arrive —
 * simulates a stream whose consumer stops iterating (client disconnect) before completion. */
class HangingStreamProvider implements AiProvider {
  isConfigured() {
    return true;
  }
  async chat(): Promise<ChatResult> {
    throw new Error("not exercised");
  }
  async *streamChat(): AsyncIterable<ChatChunk> {
    yield { type: "text_delta", text: "hello" };
    yield { type: "text_delta", text: " world" };
    await new Promise(() => {}); // never resolves — the test breaks out of the loop instead.
  }
}

async function freshTenant(): Promise<string> {
  const tenantId = randomUUID();
  await seedTenant(tenantId);
  return tenantId;
}

function chatInput(): ChatInput {
  return { messages: [{ role: "user", content: "hello" }] };
}

describe("AI Usage Foundation — invokeAi/invokeAiStream wrapper", () => {
  afterEach(() => {
    __setAiProviderForTesting(new NotConfiguredProvider());
  });
  afterAll(closeTestPool);

  it("reconciles a successful call with the provider's real reported usage", async () => {
    __setAiProviderForTesting(new FixedUsageProvider({ content: "hi", toolCalls: [], stopReason: "end_turn", usage: { inputTokens: 12, outputTokens: 34 } }));
    const tenantId = await freshTenant();
    const operationId = randomUUID();

    const result = await invokeAi(chatInput(), { tenantId, feature: "assistant_chat", operationId, pool: getTestPool() });
    expect(result.content).toBe("hi");

    const [row] = await withTenantDb(tenantId, (db) => db.select().from(aiTokenReservations).where(eq(aiTokenReservations.operationId, operationId)));
    expect(row.status).toBe("reconciled");
    expect(row.actualInputTokens).toBe(12);
    expect(row.actualOutputTokens).toBe(34);
    expect(row.feature).toBe("assistant_chat");
  });

  it("stores the given workflowId alongside its own distinct operationId", async () => {
    __setAiProviderForTesting(new FixedUsageProvider({ content: "hi", toolCalls: [], stopReason: "end_turn", usage: usage() }));
    const tenantId = await freshTenant();
    const workflowId = randomUUID();
    const op1 = randomUUID();
    const op2 = randomUUID();

    await invokeAi(chatInput(), { tenantId, feature: "course_draft_outline", operationId: op1, workflowId, pool: getTestPool() });
    await invokeAi(chatInput(), { tenantId, feature: "course_draft_lesson", operationId: op2, workflowId, pool: getTestPool() });

    const rows = await withTenantDb(tenantId, (db) => db.select().from(aiTokenReservations).where(eq(aiTokenReservations.workflowId, workflowId)));
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.operationId))).toEqual(new Set([op1, op2]));
  });

  it("releases the reservation immediately when the provider call rejects outright", async () => {
    __setAiProviderForTesting(new RejectingProvider());
    const tenantId = await freshTenant();
    const operationId = randomUUID();

    await expect(invokeAi(chatInput(), { tenantId, feature: "assistant_chat", operationId, pool: getTestPool() })).rejects.toThrow(AiProviderError);

    const [row] = await withTenantDb(tenantId, (db) => db.select().from(aiTokenReservations).where(eq(aiTokenReservations.operationId, operationId)));
    expect(row.status).toBe("released");
  });

  it("leaves the reservation 'reserved' when the caller's stream iteration stops before a \"done\" chunk arrives", async () => {
    __setAiProviderForTesting(new HangingStreamProvider());
    const tenantId = await freshTenant();
    const operationId = randomUUID();

    const chunks: ChatChunk[] = [];
    for await (const chunk of invokeAiStream(chatInput(), { tenantId, feature: "assistant_chat", operationId, pool: getTestPool() })) {
      chunks.push(chunk);
      if (chunks.length === 2) break; // simulates the client disconnecting mid-stream
    }
    expect(chunks).toHaveLength(2);

    const [row] = await withTenantDb(tenantId, (db) => db.select().from(aiTokenReservations).where(eq(aiTokenReservations.operationId, operationId)));
    expect(row.status).toBe("reserved");
  });

  it("reconciles a stream that runs to completion on its \"done\" chunk", async () => {
    class CompletingStreamProvider implements AiProvider {
      isConfigured() {
        return true;
      }
      async chat(): Promise<ChatResult> {
        throw new Error("not exercised");
      }
      async *streamChat(): AsyncIterable<ChatChunk> {
        yield { type: "text_delta", text: "hi" };
        yield { type: "done", stopReason: "end_turn", usage: { inputTokens: 5, outputTokens: 7 } };
      }
    }
    __setAiProviderForTesting(new CompletingStreamProvider());
    const tenantId = await freshTenant();
    const operationId = randomUUID();

    const chunks: ChatChunk[] = [];
    for await (const chunk of invokeAiStream(chatInput(), { tenantId, feature: "assistant_chat", operationId, pool: getTestPool() })) {
      chunks.push(chunk);
    }
    expect(chunks.at(-1)).toEqual({ type: "done", stopReason: "end_turn", usage: { inputTokens: 5, outputTokens: 7 } });

    const [row] = await withTenantDb(tenantId, (db) => db.select().from(aiTokenReservations).where(eq(aiTokenReservations.operationId, operationId)));
    expect(row.status).toBe("reconciled");
    expect(row.actualInputTokens).toBe(5);
    expect(row.actualOutputTokens).toBe(7);
  });
});
