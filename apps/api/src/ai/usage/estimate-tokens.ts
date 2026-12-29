import type { ChatMessage } from "../provider/ai-provider";

/** No tokenizer dependency exists anywhere in this codebase, and the brief explicitly discourages
 * adding one just for an admission-time estimate (reconciliation always uses the provider's own
 * real reported `usage`, which is what the ledger actually records — this estimate only gates the
 * pre-call reserve step). ~4 characters per token is the commonly-cited rough ratio for English
 * text across both Anthropic's and OpenAI's tokenizers. */
const CHARS_PER_TOKEN = 4;

/** Flat per-message overhead (role framing, message boundaries) a pure chars/4 count on `content`
 * alone would miss. */
const MESSAGE_OVERHEAD_TOKENS = 4;

/** A message carrying `images` has no chars to divide by 4 — image bytes don't map to text tokens
 * at all. This flat constant is a documented, known-rough stand-in (not derived from any provider's
 * real published vision-token pricing) purely so the pre-call estimate doesn't wildly undercount a
 * multimodal turn; reconciliation's real provider-reported usage is unaffected by this guess. */
const ESTIMATED_TOKENS_PER_IMAGE = 1500;

/** Estimates the input token cost of a `ChatInput.messages` array for the pre-call reserve step
 * (`ai/usage/reservation.ts`). Never the authoritative count — see this module's own top comment. */
export function estimateInputTokens(messages: ChatMessage[]): number {
  let total = 0;
  for (const message of messages) {
    total += MESSAGE_OVERHEAD_TOKENS;
    total += Math.ceil(message.content.length / CHARS_PER_TOKEN);
    if (message.images) {
      total += message.images.length * ESTIMATED_TOKENS_PER_IMAGE;
    }
  }
  return total;
}
