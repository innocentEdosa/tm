import { headers } from "next/headers";
import AiUsageClient from "./ai-usage-client";

export default async function AiUsagePage() {
  const headerList = await headers();
  const subdomain = headerList.get("x-tenant-subdomain") ?? "";
  return <AiUsageClient subdomain={subdomain} />;
}
