import { headers } from "next/headers";
import HandoffExchangeClient from "./handoff-exchange-client";

export default async function HandoffPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string }>;
}) {
  const headerList = await headers();
  const subdomain = headerList.get("x-tenant-subdomain") ?? "";
  const { token } = await searchParams;
  return <HandoffExchangeClient subdomain={subdomain} token={token ?? ""} />;
}
