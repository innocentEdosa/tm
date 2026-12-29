import { createPublicKey, verify, createHash } from "node:crypto";

/**
 * Minimal client for fal.ai's queue API (`queue.fal.run`). Every fal model — speech, image, video, merge —
 * is called the same way: submit → (webhook or poll status) → fetch result. Kept behind an interface
 * so tests drive the whole pipeline with a fake and never touch the network.
 */
const QUEUE_BASE = "https://queue.fal.run";

export type FalRequestState = "queued" | "running" | "completed";

export interface FalStatus {
  state: FalRequestState;
}

export type FalResult = { ok: true; output: unknown } | { ok: false; message: string; retryable: boolean };

/** What a submit returns and what status/result need later. The URLs are persisted with the job so a
 * request submitted before a restart can still be followed afterwards — no path guessing. */
export interface FalRequestRef {
  requestId: string;
  statusUrl: string;
  responseUrl: string;
}

export interface FalClient {
  isConfigured(): boolean;
  submit(endpoint: string, input: Record<string, unknown>, options?: { webhookUrl?: string }): Promise<FalRequestRef>;
  status(ref: FalRequestRef): Promise<FalStatus>;
  /** Only meaningful once `status` is completed. A failed request completes too, so the failure comes back here. */
  result(ref: FalRequestRef): Promise<FalResult>;
}

export class HttpFalClient implements FalClient {
  isConfigured(): boolean {
    return Boolean(process.env.FAL_KEY);
  }

  private headers(): Record<string, string> {
    return { Authorization: `Key ${process.env.FAL_KEY ?? ""}`, "content-type": "application/json" };
  }

  async submit(endpoint: string, input: Record<string, unknown>, options: { webhookUrl?: string } = {}): Promise<FalRequestRef> {
    const url = new URL(`${QUEUE_BASE}/${endpoint}`);
    if (options.webhookUrl) url.searchParams.set("fal_webhook", options.webhookUrl);
    const response = await fetch(url, { method: "POST", headers: this.headers(), body: JSON.stringify(input) });
    const body = (await response.json().catch(() => ({}))) as { request_id?: string; status_url?: string; response_url?: string; detail?: unknown };
    if (!response.ok || !body.request_id || !body.status_url || !body.response_url) {
      throw new Error(`fal submit to ${endpoint} failed with status ${response.status}: ${describeDetail(body.detail)}`);
    }
    return { requestId: body.request_id, statusUrl: body.status_url, responseUrl: body.response_url };
  }

  async status(ref: FalRequestRef): Promise<FalStatus> {
    const response = await fetch(ref.statusUrl, { headers: this.headers() });
    const body = (await response.json().catch(() => ({}))) as { status?: string; detail?: unknown };
    if (!response.ok) throw new Error(`fal status check failed with status ${response.status}: ${describeDetail(body.detail)}`);
    if (body.status === "COMPLETED") return { state: "completed" };
    if (body.status === "IN_PROGRESS") return { state: "running" };
    if (body.status === "IN_QUEUE") return { state: "queued" };
    throw new Error(`fal returned an unrecognized request status: "${body.status}"`);
  }

  async result(ref: FalRequestRef): Promise<FalResult> {
    const response = await fetch(ref.responseUrl, { headers: this.headers() });
    const body = (await response.json().catch(() => ({}))) as { detail?: unknown };
    if (response.ok) return { ok: true, output: body };
    // A failed or cancelled request still reports COMPLETED; its error comes back here. A 404 means the
    // result expired. Only gateway throttling is worth retrying as-is.
    return { ok: false, message: `fal request failed (status ${response.status}): ${describeDetail(body.detail)}`, retryable: response.status === 429 || response.status === 503 };
  }
}

function describeDetail(detail: unknown): string {
  if (!detail) return "unknown error";
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) return detail.map((d) => (d && typeof d === "object" && "msg" in d ? String((d as { msg: unknown }).msg) : JSON.stringify(d))).join("; ");
  return JSON.stringify(detail);
}

let activeClient: FalClient = new HttpFalClient();
export function getFalClient(): FalClient {
  return activeClient;
}
/** Test-only seam, same shape as `__setVideoProviderForTesting`. */
export function __setFalClientForTesting(client: FalClient): void {
  activeClient = client;
}

// ---------------------------------------------------------------------------------------------
// Webhook signature verification (ED25519, keys published by fal as a JWKS).
// ---------------------------------------------------------------------------------------------
const JWKS_URL = "https://rest.alpha.fal.ai/.well-known/jwks.json";
const JWKS_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CLOCK_SKEW_SECONDS = 5 * 60;

interface Jwk {
  kty: string;
  crv: string;
  x: string;
}
let jwksCache: { keys: Jwk[]; fetchedAt: number } | null = null;

export type JwksFetcher = () => Promise<Jwk[]>;
let jwksFetcher: JwksFetcher = async () => {
  const response = await fetch(JWKS_URL);
  if (!response.ok) throw new Error(`fetching fal JWKS failed with status ${response.status}`);
  return ((await response.json()) as { keys: Jwk[] }).keys;
};
export function __setJwksFetcherForTesting(fetcher: JwksFetcher): void {
  jwksFetcher = fetcher;
  jwksCache = null;
}

async function getKeys(): Promise<Jwk[]> {
  if (jwksCache && Date.now() - jwksCache.fetchedAt < JWKS_TTL_MS) return jwksCache.keys;
  const keys = await jwksFetcher();
  jwksCache = { keys, fetchedAt: Date.now() };
  return keys;
}

/** Verifies fal's `X-Fal-Webhook-*` headers over the raw body. The signed message is
 * `request_id \n user_id \n timestamp \n sha256(body)`. */
export async function verifyFalWebhook(headers: Record<string, string | string[] | undefined>, rawBody: Buffer, now: Date = new Date()): Promise<boolean> {
  const header = (name: string) => {
    const value = headers[name];
    return Array.isArray(value) ? value[0] : value;
  };
  const requestId = header("x-fal-webhook-request-id");
  const userId = header("x-fal-webhook-user-id");
  const timestamp = header("x-fal-webhook-timestamp");
  const signature = header("x-fal-webhook-signature");
  if (!requestId || !userId || !timestamp || !signature) return false;
  if (Math.abs(now.getTime() / 1000 - Number(timestamp)) > MAX_CLOCK_SKEW_SECONDS) return false;

  const message = Buffer.from([requestId, userId, timestamp, createHash("sha256").update(rawBody).digest("hex")].join("\n"), "utf-8");
  let signatureBytes: Buffer;
  try {
    signatureBytes = Buffer.from(signature, "hex");
  } catch {
    return false;
  }
  let keys: Jwk[];
  try {
    keys = await getKeys();
  } catch {
    return false;
  }
  return keys.some((jwk) => {
    try {
      return verify(null, message, createPublicKey({ key: jwk as unknown as import("node:crypto").JsonWebKey, format: "jwk" }), signatureBytes);
    } catch {
      return false;
    }
  });
}
