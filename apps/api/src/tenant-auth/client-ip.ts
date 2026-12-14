import type { FastifyRequest } from "fastify";

/** The caller's IP, or null when it can't be trusted (TRUST_PROXY unset → every request would look like
 * it came from the proxy). Null means "skip per-IP limits / don't record an IP". */
export function clientIp(request: FastifyRequest): string | null {
  return process.env.TRUST_PROXY === "true" ? request.ip : null;
}
