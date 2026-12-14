import { headers } from "next/headers";
import InviteClient from "./invite-client";

// The page behind the SMS invitation link a member gets when an admin adds their phone number
// (`https://<workspace>.<domain>/i/<code>`). Public — the link plus a code texted to the number is the proof.
export default async function InvitePage({ params }: { params: Promise<{ code: string }> }) {
  const headerList = await headers();
  const subdomain = headerList.get("x-tenant-subdomain") ?? "";
  const { code } = await params;
  return <InviteClient subdomain={subdomain} code={code} />;
}
