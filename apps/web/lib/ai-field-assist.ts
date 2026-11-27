import { tenantFetch } from "./tenant-api-client";

export type AiFieldAssistMode = "generate" | "improve";

interface FieldAssistRequestBase {
  mode: AiFieldAssistMode;
  existingValue?: string;
  context?: Record<string, unknown>;
}

export type FieldAssistRequest =
  | (FieldAssistRequestBase & { source: "system"; systemFormKey: string; fieldKey: string })
  | (FieldAssistRequestBase & { source: "form-builder"; formKey: string; fieldKey: string });

interface FieldAssistResponse {
  success: boolean;
  data?: { suggestion: string };
  message?: string;
}

/**
 * The one frontend call every AI-assist button in the app goes through — a thin wrapper around
 * `POST /tenant/ai/field-assist` (`apps/api/src/ai/field-assist-routes.ts`), using the same
 * `tenantFetch` every other tenant-scoped call in this app already uses. Kept separate from
 * `tenant-api-client.ts` itself only because it's field-assist-specific, not because the
 * mechanics differ.
 */
export async function requestFieldAssist(request: FieldAssistRequest, subdomain: string): Promise<string> {
  const json = await tenantFetch<FieldAssistResponse>("/ai/field-assist", {
    method: "POST",
    body: request,
    subdomain,
  });
  if (!json.data?.suggestion) {
    throw new Error(json.message ?? "The AI didn't return a suggestion for this field.");
  }
  return json.data.suggestion;
}
