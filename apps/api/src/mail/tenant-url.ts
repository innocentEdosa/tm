/** Public base URL for links sent in email. `https` in production, `http` for local development;
 * `PUBLIC_URL_PROTOCOL` overrides either. */
export function buildTenantUrl(subdomain: string, pathAndQuery: string): string {
  const protocol = process.env.PUBLIC_URL_PROTOCOL ?? (process.env.NODE_ENV === "production" ? "https" : "http");
  const rootDomain = process.env.ROOT_DOMAIN ?? "tm.com";
  return `${protocol}://${subdomain}.${rootDomain}${pathAndQuery}`;
}
