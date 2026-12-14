import { headers } from "next/headers";
import ForgotPasswordForm from "./forgot-password-form";

export default async function ForgotPasswordPage({ searchParams }: { searchParams: Promise<{ by?: string }> }) {
  const headerList = await headers();
  const subdomain = headerList.get("x-tenant-subdomain") ?? "";
  const { by } = await searchParams;
  return <ForgotPasswordForm subdomain={subdomain} by={by === "phone" ? "phone" : "email"} />;
}
