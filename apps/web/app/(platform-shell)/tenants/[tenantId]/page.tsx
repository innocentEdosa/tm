"use client";

// Super Admin Tenant Console spec (020), extended by Super Admin Edit Tenant Configuration (022) —
// a tenant-scoped console reached via the "Manage" row action on the Tenants list
// (tenants/page.tsx). Renders inside the Super Admin's own platform dashboard shell — never by
// navigating to the tenant's own subdomain (spec 020 FR-002). Single-file Client Component,
// matching this shell's established convention (tenants/page.tsx, admin/permissions/page.tsx).
// Spec 022 formally reverses spec 020's FR-014 — this page now edits members, roles, departments,
// and custom field definitions, each via a Modal, matching the same pattern already proven by the
// Add Member modal (spec 021).
import { useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import type { ApiResponse } from "@tm/types";
import { Badge, Button, Input, Modal, Pagination } from "@tm/ui";
import BulkImportModal from "@/app/_shared/team-bulk-import-modal";
import { startTenantBulkImport, pollTenantBulkImportJob } from "@/lib/platform-team-bulk-import";

const API_BASE = "/platform-api";
const PAGE_SIZE = 25;
const FIELD_TYPES = ["text", "textarea", "number", "date", "select", "multiselect"] as const;
type FieldType = (typeof FIELD_TYPES)[number];

interface TenantDetail {
  id: string;
  name: string;
  subdomain: string;
  status: string;
  isArchived: boolean;
  isPendingDeletion: boolean;
  primaryContactName: string;
  primaryContactEmail: string;
  createdAt: string;
}

interface DepartmentRow {
  id: string;
  name: string;
  description: string | null;
  status: string;
  parentDepartmentId: string | null;
  memberCount: number;
  hasChildren: boolean;
  manager: { id: string; fullName: string } | null;
  assistantManager: { id: string; fullName: string } | null;
}

interface RoleRow {
  id: string;
  name: string;
  description: string | null;
  permissionKeys: string[];
  isSystem: boolean;
  memberCount: number;
}

interface PermissionCatalogEntry {
  key: string;
  displayName: string;
  description: string;
  category: string;
}

interface MemberRow {
  id: string;
  fullName: string;
  email: string;
  roleId: string;
  roleName: string;
  departmentId: string | null;
  departmentName: string | null;
  accountStatus: "invited" | "active";
  archived: boolean;
}

interface MembersData {
  members: MemberRow[];
  meta: { page: number; pageSize: number; total: number };
}

interface FormDefinitionRow {
  key: string;
  name: string;
  description: string;
}

interface FieldRow {
  id: string;
  fieldKey: string;
  label: string;
  fieldType: FieldType;
  options: string[] | null;
  isRequired: boolean;
  scope: "system" | "global" | "tenant";
  isSystem: boolean;
}

interface AiUsageFeatureBreakdown {
  feature: string;
  tokens: number;
}

interface AiUsageUserBreakdown {
  userId: string | null;
  tokens: number;
}

interface AiUsagePeriodSummary {
  periodStart: string;
  periodEnd: string;
  tokensConsumed: number;
  tokenAllowance: number | null;
  unlimited: boolean;
}

interface AiQuotaAdjustmentRow {
  id: string;
  adjustedBySuperAdminId: string | null;
  previousAllowance: number | null;
  newAllowance: number | null;
  previousUnlimited: boolean | null;
  newUnlimited: boolean | null;
  temporaryIncreaseTokens: number | null;
  temporaryIncreaseExpiresAt: string | null;
  reason: string | null;
  createdAt: string;
}

interface AiUsageDetail {
  enabled: boolean;
  enforcementMode: "tracking_only" | "enforced";
  unlimited: boolean;
  tokenAllowance: number | null;
  tokensConsumed: number;
  tokensReserved: number;
  totalCostUsd: number | null;
  monetarySpendLimitUsd: number | null;
  /** Video lessons are billed per render, not in tokens, so they have their own model pin and monthly budget. */
  videoModel: string | null;
  videoBudgetUsd: number | null;
  /** This month's video spend plus in-flight jobs at their projected cost. */
  videoCommittedUsd: number;
  videoCostUsd: number;
  videoJobs: number;
  costConsumedUsd: number;
  costReservedUsd: number;
  temporaryIncreaseTokens: number;
  temporaryIncreaseExpiresAt: string | null;
  periodStart: string;
  periodEnd: string;
  breakdownByFeature: AiUsageFeatureBreakdown[];
  breakdownByUser: AiUsageUserBreakdown[];
  history: AiUsagePeriodSummary[];
  adjustments: AiQuotaAdjustmentRow[];
}

type Tab = "company" | "departments" | "roles" | "members" | "forms" | "ai-usage";

const TABS: { id: Tab; label: string }[] = [
  { id: "company", label: "Company" },
  { id: "departments", label: "Departments" },
  { id: "roles", label: "Roles" },
  { id: "members", label: "Members" },
  { id: "forms", label: "Forms" },
  { id: "ai-usage", label: "AI Usage" },
];

function statusBadgeVariant(status: string): "success" | "accent" | "neutral" | "warning" {
  if (status === "active") return "success";
  if (status === "trial") return "accent";
  return "warning";
}

/**
 * `navigator.clipboard` only exists in a secure context (HTTPS, or the literal hostname
 * "localhost") — over plain HTTP on any other hostname (e.g. local dev's `http://lvh.me:3010`, or
 * any tenant subdomain that hasn't yet gotten HTTPS), it's `undefined` and silently does nothing.
 * Falls back to the older `execCommand("copy")` path via a temporary off-screen textarea, which
 * works regardless of secure-context status.
 */
async function copyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fall through to the execCommand fallback below
    }
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();
  let succeeded = false;
  try {
    succeeded = document.execCommand("copy");
  } catch {
    succeeded = false;
  }
  document.body.removeChild(textarea);
  return succeeded;
}

/** Builds a parent-id → children map and renders each department indented by its depth in the
 * hierarchy — the same visual idiom as the tenant-side department-settings-client.tsx. Spec 022 adds
 * an Edit action per row (previously read-only, spec 020 FR-014). */
function renderDepartmentRows(
  departments: DepartmentRow[],
  parentId: string | null,
  depth: number,
  onEdit: (dept: DepartmentRow) => void,
): React.ReactNode[] {
  const rows = departments.filter((d) => d.parentDepartmentId === parentId);
  return rows.flatMap((dept) => {
    const row = (
      <tr key={dept.id} className="border-t border-border">
        <td className="px-4 py-3 text-sm text-primary">
          <span style={{ paddingLeft: `${depth * 20}px` }}>{dept.name}</span>
        </td>
        <td className="px-4 py-3 text-sm text-secondary">{dept.memberCount}</td>
        <td className="px-4 py-3 text-sm">
          <Badge variant={dept.status === "active" ? "success" : "neutral"}>
            {dept.status === "active" ? "Active" : "Archived"}
          </Badge>
        </td>
        <td className="px-4 py-3 text-sm text-secondary">{dept.manager?.fullName ?? "—"}</td>
        <td className="px-4 py-3 text-sm text-secondary">{dept.assistantManager?.fullName ?? "—"}</td>
        <td className="px-4 py-3 text-right">
          <Button type="button" variant="outline" onClick={() => onEdit(dept)}>
            Edit
          </Button>
        </td>
      </tr>
    );
    return [row, ...renderDepartmentRows(departments, dept.id, depth + 1, onEdit)];
  });
}

interface DepartmentFormState {
  name: string;
  description: string;
  parentDepartmentId: string;
  status: "active" | "archived";
  managerId: string;
  assistantManagerId: string;
}

const EMPTY_DEPARTMENT_FORM: DepartmentFormState = {
  name: "",
  description: "",
  parentDepartmentId: "",
  status: "active",
  managerId: "",
  assistantManagerId: "",
};

interface RoleFormState {
  name: string;
  description: string;
  permissionKeys: Set<string>;
}

const EMPTY_ROLE_FORM: RoleFormState = { name: "", description: "", permissionKeys: new Set() };

interface FieldFormState {
  label: string;
  fieldKey: string;
  fieldType: FieldType;
  options: string;
  isRequired: boolean;
}

const EMPTY_FIELD_FORM: FieldFormState = {
  label: "",
  fieldKey: "",
  fieldType: "text",
  options: "",
  isRequired: false,
};

class UnauthenticatedError extends Error {}
class NotFoundError extends Error {}

export default function TenantConsolePage() {
  const params = useParams<{ tenantId: string }>();
  const router = useRouter();
  const tenantId = params.tenantId;
  const queryClient = useQueryClient();

  const [tab, setTab] = useState<Tab>("company");

  const tenantQuery = useQuery({
    queryKey: ["tenant-detail", tenantId],
    queryFn: async () => {
      const res = await fetch(`${API_BASE}/tenants/${tenantId}`, { credentials: "include", cache: "no-store" });
      if (res.status === 401) throw new UnauthenticatedError();
      if (res.status === 404) throw new NotFoundError();
      if (!res.ok) throw new Error("load-failed");
      const json = (await res.json()) as ApiResponse<TenantDetail>;
      return json.data;
    },
    retry: false,
  });
  const tenant: TenantDetail | null | "loading" | "error" | "unauthenticated" = tenantQuery.isPending
    ? "loading"
    : tenantQuery.error instanceof UnauthenticatedError
      ? "unauthenticated"
      : tenantQuery.error instanceof NotFoundError
        ? null
        : tenantQuery.error
          ? "error"
          : tenantQuery.data!;

  const departmentsQuery = useQuery({
    queryKey: ["tenant-console-departments", tenantId],
    queryFn: async () => {
      const res = await fetch(`${API_BASE}/tenants/${tenantId}/departments`, { credentials: "include", cache: "no-store" });
      const json = (await res.json()) as ApiResponse<DepartmentRow[]>;
      return json.data ?? [];
    },
  });
  const departments = departmentsQuery.data ?? null;

  const rolesQuery = useQuery({
    queryKey: ["tenant-console-roles", tenantId],
    queryFn: async () => {
      const res = await fetch(`${API_BASE}/tenants/${tenantId}/roles`, { credentials: "include", cache: "no-store" });
      const json = (await res.json()) as ApiResponse<RoleRow[]>;
      return json.data ?? [];
    },
  });
  const roles = rolesQuery.data ?? null;

  const permissionCatalogQuery = useQuery({
    queryKey: ["tenant-console-permission-catalog", tenantId],
    queryFn: async () => {
      const res = await fetch(`${API_BASE}/tenants/${tenantId}/permission-catalog`, { credentials: "include", cache: "no-store" });
      const json = (await res.json()) as ApiResponse<PermissionCatalogEntry[]>;
      return json.data ?? [];
    },
  });
  const permissionCatalog = permissionCatalogQuery.data ?? null;

  const [memberSearch, setMemberSearch] = useState("");
  const [memberPage, setMemberPage] = useState(1);

  const [resetTarget, setResetTarget] = useState<MemberRow | null>(null);
  const [resetError, setResetError] = useState<string | null>(null);
  const [resetResult, setResetResult] = useState<{ member: MemberRow; password: string } | null>(null);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const [inviteNotice, setInviteNotice] = useState<{ kind: "success" | "error"; text: string } | null>(null);

  // Bulk-upload members from the Tenant Console, same capability a tenant admin already has from
  // Settings → Team — reuses the exact same multi-step modal (`app/_shared/team-bulk-import-modal.tsx`)
  // via `lib/platform-team-bulk-import.ts`'s Super-Admin-session-authenticated network calls.
  const [bulkImportOpen, setBulkImportOpen] = useState(false);

  // Super Admin Add Member spec (021)
  const [addMemberOpen, setAddMemberOpen] = useState(false);
  const [addMemberForm, setAddMemberForm] = useState({
    fullName: "",
    email: "",
    roleId: "",
    departmentId: "",
  });
  const [addMemberError, setAddMemberError] = useState<string | null>(null);

  // Super Admin Edit Tenant Configuration spec (022) — Edit Member
  const [editMemberTarget, setEditMemberTarget] = useState<MemberRow | null>(null);
  const [editMemberForm, setEditMemberForm] = useState({
    fullName: "",
    roleId: "",
    departmentId: "",
    archived: false,
  });
  const [editMemberCustomFieldValues, setEditMemberCustomFieldValues] = useState<Record<string, unknown>>({});
  const [editMemberError, setEditMemberError] = useState<string | null>(null);

  // Spec 022 — Roles: create/edit
  const [roleModalOpen, setRoleModalOpen] = useState<{ mode: "create" | "edit"; roleId?: string } | null>(null);
  const [roleForm, setRoleForm] = useState<RoleFormState>(EMPTY_ROLE_FORM);
  const [roleFormError, setRoleFormError] = useState<string | null>(null);
  const [deleteRoleTarget, setDeleteRoleTarget] = useState<RoleRow | null>(null);
  const [deleteRoleError, setDeleteRoleError] = useState<string | null>(null);

  // Spec 022 — Departments: create/edit
  const [departmentModalOpen, setDepartmentModalOpen] = useState<{ mode: "create" | "edit"; departmentId?: string } | null>(
    null,
  );
  const [departmentForm, setDepartmentForm] = useState<DepartmentFormState>(EMPTY_DEPARTMENT_FORM);
  const [departmentFormError, setDepartmentFormError] = useState<string | null>(null);

  // Spec 022 — Forms tab: form-type selector + field list + create/edit field
  const [fieldModalOpen, setFieldModalOpen] = useState<{ mode: "create" | "edit"; fieldId?: string } | null>(null);
  const [fieldForm, setFieldForm] = useState<FieldFormState>(EMPTY_FIELD_FORM);
  const [fieldFormError, setFieldFormError] = useState<string | null>(null);

  useEffect(() => {
    if (tenant === "unauthenticated") router.replace("/platform/login");
  }, [tenant, router]);

  function loadDepartments() {
    queryClient.invalidateQueries({ queryKey: ["tenant-console-departments", tenantId] });
  }
  function loadRoles() {
    queryClient.invalidateQueries({ queryKey: ["tenant-console-roles", tenantId] });
  }

  const membersQuery = useQuery({
    queryKey: ["tenant-console-members", tenantId, memberPage, memberSearch],
    queryFn: async () => {
      const query = new URLSearchParams({
        page: String(memberPage),
        pageSize: String(PAGE_SIZE),
        ...(memberSearch ? { search: memberSearch } : {}),
      });
      const res = await fetch(`${API_BASE}/tenants/${tenantId}/members?${query}`, {
        credentials: "include",
        cache: "no-store",
      });
      const json = (await res.json()) as ApiResponse<MemberRow[]> & { meta?: MembersData["meta"] };
      return {
        members: json.data ?? [],
        meta: json.meta ?? { page: memberPage, pageSize: PAGE_SIZE, total: 0 },
      };
    },
    // Also needed (page 1, unfiltered) by the department create/edit modal's manager pickers below,
    // regardless of which tab is currently active — mirrors the original "fetch if not loaded yet"
    // trigger those modals used to call directly.
    enabled: tab === "members" || departmentModalOpen !== null,
  });
  const members = membersQuery.data ?? null;

  function loadMembers() {
    queryClient.invalidateQueries({ queryKey: ["tenant-console-members", tenantId] });
  }

  const formDefinitionsQuery = useQuery({
    queryKey: ["tenant-console-form-definitions", tenantId],
    queryFn: async () => {
      const res = await fetch(`${API_BASE}/tenants/${tenantId}/form-definitions`, { credentials: "include", cache: "no-store" });
      const json = (await res.json()) as ApiResponse<FormDefinitionRow[]>;
      return json.data ?? [];
    },
    enabled: tab === "forms",
  });
  const formDefinitions = formDefinitionsQuery.data ?? null;

  const [selectedFormKey, setSelectedFormKey] = useState<string | null>(null);
  useEffect(() => {
    if (formDefinitionsQuery.data && formDefinitionsQuery.data.length > 0) {
      setSelectedFormKey((current) => current ?? formDefinitionsQuery.data[0].key);
    }
  }, [formDefinitionsQuery.data]);

  const formFieldsQuery = useQuery({
    queryKey: ["tenant-console-form-fields", tenantId, selectedFormKey],
    queryFn: async () => {
      const res = await fetch(`${API_BASE}/tenants/${tenantId}/custom-fields?formKey=${encodeURIComponent(selectedFormKey!)}`, {
        credentials: "include",
        cache: "no-store",
      });
      const json = (await res.json()) as ApiResponse<FieldRow[]>;
      return json.data ?? [];
    },
    enabled: tab === "forms" && !!selectedFormKey,
  });
  const formFields = formFieldsQuery.data ?? null;

  function loadFormFields(formKey: string) {
    queryClient.invalidateQueries({ queryKey: ["tenant-console-form-fields", tenantId, formKey] });
  }

  // AI Usage Foundation Phase 3 — mirrors the forms tab's query/mutation shape exactly.
  const aiUsageQuery = useQuery({
    queryKey: ["tenant-console-ai-usage", tenantId],
    queryFn: async () => {
      const res = await fetch(`${API_BASE}/tenants/${tenantId}/ai-usage`, { credentials: "include", cache: "no-store" });
      const json = (await res.json()) as ApiResponse<AiUsageDetail>;
      return json.data ?? null;
    },
    enabled: tab === "ai-usage",
  });
  const aiUsage = aiUsageQuery.data ?? null;

  const [aiConfigForm, setAiConfigForm] = useState<{
    enabled: boolean;
    enforcementMode: "tracking_only" | "enforced";
    unlimited: boolean;
    tokenAllowance: string;
    monetarySpendLimitUsd: string;
    videoModel: string;
    videoBudgetUsd: string;
    reason: string;
  } | null>(null);
  const [aiConfigFormError, setAiConfigFormError] = useState<string | null>(null);

  useEffect(() => {
    if (aiUsage && !aiConfigForm) {
      setAiConfigForm({
        enabled: aiUsage.enabled,
        enforcementMode: aiUsage.enforcementMode,
        unlimited: aiUsage.unlimited,
        tokenAllowance: aiUsage.tokenAllowance !== null ? String(aiUsage.tokenAllowance) : "",
        monetarySpendLimitUsd: aiUsage.monetarySpendLimitUsd !== null ? String(aiUsage.monetarySpendLimitUsd) : "",
        videoModel: aiUsage.videoModel ?? "",
        videoBudgetUsd: aiUsage.videoBudgetUsd !== null ? String(aiUsage.videoBudgetUsd) : "",
        reason: "",
      });
    }
    // Re-sync whenever a fresh read lands after a save, so the form reflects the just-applied
    // values (including the reason field clearing) rather than staying on stale local edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [aiUsage?.enabled, aiUsage?.enforcementMode, aiUsage?.unlimited, aiUsage?.tokenAllowance, aiUsage?.monetarySpendLimitUsd, aiUsage?.videoModel, aiUsage?.videoBudgetUsd]);

  const aiConfigMutation = useMutation({
    mutationFn: async () => {
      if (!aiConfigForm) return;
      const payload = {
        enabled: aiConfigForm.enabled,
        enforcementMode: aiConfigForm.enforcementMode,
        unlimited: aiConfigForm.unlimited,
        tokenAllowance: aiConfigForm.unlimited ? null : Number(aiConfigForm.tokenAllowance),
        monetarySpendLimitUsd: aiConfigForm.monetarySpendLimitUsd.trim() ? Number(aiConfigForm.monetarySpendLimitUsd) : null,
        videoModel: aiConfigForm.videoModel || null,
        videoBudgetUsd: aiConfigForm.videoBudgetUsd.trim() ? Number(aiConfigForm.videoBudgetUsd) : null,
        reason: aiConfigForm.reason.trim() || undefined,
      };
      const res = await fetch(`${API_BASE}/tenants/${tenantId}/ai-config`, {
        method: "PATCH",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as ApiResponse<unknown>;
      if (!res.ok || !json.success) throw new Error(json.message ?? "Couldn't save these AI usage settings. Try again.");
    },
    onSuccess: () => {
      setAiConfigForm(null); // re-seeded from the fresh read below once it lands
      queryClient.invalidateQueries({ queryKey: ["tenant-console-ai-usage", tenantId] });
    },
    onError: (err: Error) => setAiConfigFormError(err.message || "Couldn't reach the server. Try again."),
  });

  function submitAiConfigForm() {
    if (!aiConfigForm) return;
    if (!aiConfigForm.unlimited && (!aiConfigForm.tokenAllowance.trim() || Number(aiConfigForm.tokenAllowance) <= 0)) {
      setAiConfigFormError("Enter a positive monthly token allowance, or mark usage as unlimited.");
      return;
    }
    setAiConfigFormError(null);
    aiConfigMutation.mutate();
  }

  const [temporaryIncreaseForm, setTemporaryIncreaseForm] = useState({ tokens: "", expiresInHours: "24", reason: "" });
  const [temporaryIncreaseError, setTemporaryIncreaseError] = useState<string | null>(null);

  const temporaryIncreaseMutation = useMutation({
    mutationFn: async () => {
      const payload = {
        tokens: Number(temporaryIncreaseForm.tokens),
        expiresInHours: Number(temporaryIncreaseForm.expiresInHours),
        reason: temporaryIncreaseForm.reason.trim() || undefined,
      };
      const res = await fetch(`${API_BASE}/tenants/${tenantId}/ai-config/temporary-increase`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as ApiResponse<unknown>;
      if (!res.ok || !json.success) throw new Error(json.message ?? "Couldn't grant this temporary increase. Try again.");
    },
    onSuccess: () => {
      setTemporaryIncreaseForm({ tokens: "", expiresInHours: "24", reason: "" });
      queryClient.invalidateQueries({ queryKey: ["tenant-console-ai-usage", tenantId] });
    },
    onError: (err: Error) => setTemporaryIncreaseError(err.message || "Couldn't reach the server. Try again."),
  });

  function submitTemporaryIncreaseForm() {
    if (!temporaryIncreaseForm.tokens.trim() || Number(temporaryIncreaseForm.tokens) <= 0) {
      setTemporaryIncreaseError("Enter a positive number of tokens.");
      return;
    }
    setTemporaryIncreaseError(null);
    temporaryIncreaseMutation.mutate();
  }

  const resetMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(
        `${API_BASE}/tenants/${tenantId}/members/${resetTarget!.id}/reset-password`,
        { method: "POST", credentials: "include" },
      );
      const json = (await res.json()) as ApiResponse<{ generatedPassword: string }>;
      if (!res.ok || !json.success) throw new Error(json.message ?? "Couldn't reset this member's password. Try again.");
      return json.data.generatedPassword;
    },
    onSuccess: (password) => {
      setResetResult({ member: resetTarget!, password });
      setCopyState("idle");
      setResetTarget(null);
    },
    onError: (err: Error) => setResetError(err.message || "Couldn't reach the server. Try again."),
  });

  const resendInviteMutation = useMutation({
    mutationFn: async (member: MemberRow) => {
      const res = await fetch(`${API_BASE}/tenants/${tenantId}/members/${member.id}/resend-invite`, { method: "POST", credentials: "include" });
      const json = (await res.json()) as ApiResponse<{ email: string; sms: string }>;
      if (!res.ok || !json.success) throw new Error(json.message ?? "Couldn't resend this invitation. Try again.");
      return { member, result: json.data };
    },
    onSuccess: ({ member, result }) => {
      const channels = [result.email === "sent" ? "email" : null, result.sms === "sent" ? "text message" : null].filter(Boolean).join(" and ");
      const partial = result.email === "failed" || result.sms === "failed" || result.sms === "unavailable";
      setInviteNotice({
        kind: "success",
        text: `Invitation re-sent to ${member.fullName} by ${channels}.${partial ? " One channel couldn't be delivered." : ""}`,
      });
    },
    onError: (err: Error) => setInviteNotice({ kind: "error", text: err.message || "Couldn't reach the server. Try again." }),
  });

  function submitReset() {
    if (!resetTarget) return;
    setResetError(null);
    resetMutation.mutate();
  }

  function openAddMember() {
    setAddMemberForm({ fullName: "", email: "", roleId: "", departmentId: "" });
    setAddMemberError(null);
    setAddMemberOpen(true);
  }

  const addMemberMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`${API_BASE}/tenants/${tenantId}/members`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          fullName: addMemberForm.fullName.trim(),
          email: addMemberForm.email.trim(),
          roleId: addMemberForm.roleId,
          departmentId: addMemberForm.departmentId || undefined,
        }),
      });
      const json = (await res.json()) as ApiResponse<{ id: string; email: string }>;
      if (!res.ok || !json.success) throw new Error(json.message ?? "Couldn't add this member. Try again.");
    },
    onSuccess: () => {
      setAddMemberOpen(false);
      loadMembers();
    },
    onError: (err: Error) => setAddMemberError(err.message || "Couldn't reach the server. Try again."),
  });

  function submitAddMember() {
    setAddMemberError(null);
    addMemberMutation.mutate();
  }

  // Spec 022 — Edit Member
  function openEditMember(member: MemberRow) {
    setEditMemberTarget(member);
    setEditMemberForm({
      fullName: member.fullName,
      roleId: member.roleId,
      departmentId: member.departmentId ?? "",
      archived: member.archived,
    });
    setEditMemberError(null);
  }

  const editMemberCustomFieldValuesQuery = useQuery({
    queryKey: ["tenant-console-member-custom-field-values", tenantId, editMemberTarget?.id],
    queryFn: async () => {
      const res = await fetch(`${API_BASE}/tenants/${tenantId}/members/${editMemberTarget!.id}/custom-field-values`, {
        credentials: "include",
        cache: "no-store",
      });
      const json = (await res.json()) as ApiResponse<Record<string, unknown>>;
      return json.data ?? {};
    },
    enabled: !!editMemberTarget,
  });

  const editMemberFieldsQuery = useQuery({
    queryKey: ["tenant-console-member-fields", tenantId],
    queryFn: async () => {
      const res = await fetch(`${API_BASE}/tenants/${tenantId}/custom-fields?formKey=member`, {
        credentials: "include",
        cache: "no-store",
      });
      const json = (await res.json()) as ApiResponse<FieldRow[]>;
      return json.data ?? [];
    },
    // Also needed (unconditionally once open) by the bulk-import modal's own column-mapping step —
    // same query, same cache entry, just a second trigger for `enabled` alongside Edit Member's.
    enabled: !!editMemberTarget || bulkImportOpen,
  });

  useEffect(() => {
    if (!editMemberTarget) {
      setEditMemberCustomFieldValues({});
      return;
    }
    if (editMemberCustomFieldValuesQuery.data) setEditMemberCustomFieldValues(editMemberCustomFieldValuesQuery.data);
  }, [editMemberTarget, editMemberCustomFieldValuesQuery.data]);

  const editMemberFields = editMemberTarget ? (editMemberFieldsQuery.data ?? null) : null;

  function renderEditMemberCustomField(field: FieldRow): React.ReactNode {
    const inputId = `edit-member-custom-${field.fieldKey}`;
    return (
      <div key={field.id}>
        <label className="field-label" htmlFor={inputId}>
          {field.label}
          {field.isRequired ? " *" : ""}
        </label>
        {field.fieldType === "textarea" ? (
          <textarea
            id={inputId}
            className="field-input"
            rows={3}
            value={(editMemberCustomFieldValues[field.fieldKey] as string) ?? ""}
            onChange={(e) =>
              setEditMemberCustomFieldValues((v) => ({ ...v, [field.fieldKey]: e.target.value }))
            }
          />
        ) : field.fieldType === "select" ? (
          <select
            id={inputId}
            className="field-input"
            value={(editMemberCustomFieldValues[field.fieldKey] as string) ?? ""}
            onChange={(e) =>
              setEditMemberCustomFieldValues((v) => ({ ...v, [field.fieldKey]: e.target.value }))
            }
          >
            <option value="">— Select —</option>
            {(field.options ?? []).map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </select>
        ) : field.fieldType === "multiselect" ? (
          <select
            id={inputId}
            className="field-input"
            multiple
            value={(editMemberCustomFieldValues[field.fieldKey] as string[]) ?? []}
            onChange={(e) =>
              setEditMemberCustomFieldValues((v) => ({
                ...v,
                [field.fieldKey]: Array.from(e.target.selectedOptions, (o) => o.value),
              }))
            }
          >
            {(field.options ?? []).map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </select>
        ) : (
          <input
            id={inputId}
            type={field.fieldType === "number" ? "number" : field.fieldType === "date" ? "date" : "text"}
            className="field-input"
            value={(editMemberCustomFieldValues[field.fieldKey] as string | number) ?? ""}
            onChange={(e) =>
              setEditMemberCustomFieldValues((v) => ({
                ...v,
                [field.fieldKey]: field.fieldType === "number" ? e.target.valueAsNumber : e.target.value,
              }))
            }
          />
        )}
      </div>
    );
  }

  const editMemberMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`${API_BASE}/tenants/${tenantId}/members/${editMemberTarget!.id}`, {
        method: "PATCH",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          fullName: editMemberForm.fullName.trim(),
          roleId: editMemberForm.roleId,
          departmentId: editMemberForm.departmentId || null,
          archived: editMemberForm.archived,
          customFieldValues: editMemberCustomFieldValues,
        }),
      });
      const json = (await res.json()) as ApiResponse<unknown> & { errors?: { fieldKey: string; message: string }[] };
      if (!res.ok || !json.success) {
        throw new Error(json.message ?? json.errors?.map((e) => e.message).join(", ") ?? "Couldn't save this member. Try again.");
      }
    },
    onSuccess: () => {
      setEditMemberTarget(null);
      loadMembers();
    },
    onError: (err: Error) => setEditMemberError(err.message || "Couldn't reach the server. Try again."),
  });

  function submitEditMember() {
    if (!editMemberTarget) return;
    setEditMemberError(null);
    editMemberMutation.mutate();
  }

  // Spec 022 — Roles: create/edit/delete
  function openCreateRole() {
    setRoleForm(EMPTY_ROLE_FORM);
    setRoleFormError(null);
    setRoleModalOpen({ mode: "create" });
  }

  function openEditRole(role: RoleRow) {
    setRoleForm({ name: role.name, description: role.description ?? "", permissionKeys: new Set(role.permissionKeys) });
    setRoleFormError(null);
    setRoleModalOpen({ mode: "edit", roleId: role.id });
  }

  const roleFormMutation = useMutation({
    mutationFn: async () => {
      const payload = {
        name: roleForm.name.trim(),
        description: roleForm.description.trim() || undefined,
        permissionKeys: Array.from(roleForm.permissionKeys),
      };
      const url =
        roleModalOpen!.mode === "create"
          ? `${API_BASE}/tenants/${tenantId}/roles`
          : `${API_BASE}/tenants/${tenantId}/roles/${roleModalOpen!.roleId}`;
      const res = await fetch(url, {
        method: roleModalOpen!.mode === "create" ? "POST" : "PATCH",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as ApiResponse<unknown>;
      if (!res.ok || !json.success) throw new Error(json.message ?? "Couldn't save this role. Try again.");
    },
    onSuccess: () => {
      setRoleModalOpen(null);
      loadRoles();
    },
    onError: (err: Error) => setRoleFormError(err.message || "Couldn't reach the server. Try again."),
  });

  function submitRoleForm() {
    if (!roleModalOpen) return;
    setRoleFormError(null);
    roleFormMutation.mutate();
  }

  const deleteRoleMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`${API_BASE}/tenants/${tenantId}/roles/${deleteRoleTarget!.id}`, {
        method: "DELETE",
        credentials: "include",
      });
      if (res.status !== 204) {
        const json = (await res.json().catch(() => ({}))) as ApiResponse<unknown>;
        throw new Error(json.message ?? "Couldn't delete this role. Try again.");
      }
    },
    onSuccess: () => {
      setDeleteRoleTarget(null);
      loadRoles();
    },
    onError: (err: Error) => setDeleteRoleError(err.message || "Couldn't reach the server. Try again."),
  });

  function submitDeleteRole() {
    if (!deleteRoleTarget) return;
    setDeleteRoleError(null);
    deleteRoleMutation.mutate();
  }

  function togglePermission(key: string) {
    setRoleForm((f) => {
      const next = new Set(f.permissionKeys);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return { ...f, permissionKeys: next };
    });
  }

  // Spec 022 — Departments: create/edit
  function openCreateDepartment() {
    setDepartmentForm(EMPTY_DEPARTMENT_FORM);
    setDepartmentFormError(null);
    setDepartmentModalOpen({ mode: "create" });
  }

  function openEditDepartment(dept: DepartmentRow) {
    setDepartmentForm({
      name: dept.name,
      description: dept.description ?? "",
      parentDepartmentId: dept.parentDepartmentId ?? "",
      status: dept.status === "archived" ? "archived" : "active",
      managerId: dept.manager?.id ?? "",
      assistantManagerId: dept.assistantManager?.id ?? "",
    });
    setDepartmentFormError(null);
    setDepartmentModalOpen({ mode: "edit", departmentId: dept.id });
  }

  const departmentFormMutation = useMutation({
    mutationFn: async () => {
      const payload = {
        name: departmentForm.name.trim(),
        description: departmentForm.description.trim() || undefined,
        parentDepartmentId: departmentForm.parentDepartmentId || null,
        status: departmentForm.status,
        managerId: departmentForm.managerId || null,
        assistantManagerId: departmentForm.assistantManagerId || null,
      };
      const url =
        departmentModalOpen!.mode === "create"
          ? `${API_BASE}/tenants/${tenantId}/departments`
          : `${API_BASE}/tenants/${tenantId}/departments/${departmentModalOpen!.departmentId}`;
      const res = await fetch(url, {
        method: departmentModalOpen!.mode === "create" ? "POST" : "PATCH",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as ApiResponse<unknown>;
      if (!res.ok || !json.success) throw new Error(json.message ?? "Couldn't save this department. Try again.");
    },
    onSuccess: () => {
      setDepartmentModalOpen(null);
      loadDepartments();
    },
    onError: (err: Error) => setDepartmentFormError(err.message || "Couldn't reach the server. Try again."),
  });

  function submitDepartmentForm() {
    if (!departmentModalOpen) return;
    setDepartmentFormError(null);
    departmentFormMutation.mutate();
  }

  // Spec 022 — Forms tab: create/edit/archive field
  function openCreateField() {
    setFieldForm(EMPTY_FIELD_FORM);
    setFieldFormError(null);
    setFieldModalOpen({ mode: "create" });
  }

  function openEditField(field: FieldRow) {
    setFieldForm({
      label: field.label,
      fieldKey: field.fieldKey,
      fieldType: field.fieldType,
      options: (field.options ?? []).join(", "),
      isRequired: field.isRequired,
    });
    setFieldFormError(null);
    setFieldModalOpen({ mode: "edit", fieldId: field.id });
  }

  const fieldFormMutation = useMutation({
    mutationFn: async () => {
      const options =
        fieldForm.fieldType === "select" || fieldForm.fieldType === "multiselect"
          ? fieldForm.options.split(",").map((o) => o.trim()).filter(Boolean)
          : undefined;
      const url =
        fieldModalOpen!.mode === "create"
          ? `${API_BASE}/tenants/${tenantId}/custom-fields`
          : `${API_BASE}/tenants/${tenantId}/custom-fields/${fieldModalOpen!.fieldId}`;
      const payload =
        fieldModalOpen!.mode === "create"
          ? {
              formKey: selectedFormKey,
              label: fieldForm.label.trim(),
              fieldKey: fieldForm.fieldKey.trim() || undefined,
              fieldType: fieldForm.fieldType,
              options,
              isRequired: fieldForm.isRequired,
            }
          : {
              label: fieldForm.label.trim(),
              fieldType: fieldForm.fieldType,
              options,
              isRequired: fieldForm.isRequired,
            };
      const res = await fetch(url, {
        method: fieldModalOpen!.mode === "create" ? "POST" : "PATCH",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as ApiResponse<unknown>;
      if (!res.ok || !json.success) throw new Error(json.message ?? "Couldn't save this field. Try again.");
    },
    onSuccess: () => {
      setFieldModalOpen(null);
      loadFormFields(selectedFormKey!);
    },
    onError: (err: Error) => setFieldFormError(err.message || "Couldn't reach the server. Try again."),
  });

  function submitFieldForm() {
    if (!fieldModalOpen || !selectedFormKey) return;
    setFieldFormError(null);
    fieldFormMutation.mutate();
  }

  const archiveFieldMutation = useMutation({
    mutationFn: async (field: FieldRow) => {
      await fetch(`${API_BASE}/tenants/${tenantId}/custom-fields/${field.id}`, {
        method: "PATCH",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ archived: true }),
      });
    },
    onSuccess: () => {
      if (selectedFormKey) loadFormFields(selectedFormKey);
    },
  });

  function archiveField(field: FieldRow) {
    if (!selectedFormKey) return;
    archiveFieldMutation.mutate(field);
  }

  if (tenant === "loading" || tenant === "unauthenticated") {
    return <p className="mx-auto max-w-6xl px-4 py-8 text-sm text-slate-600">Loading…</p>;
  }

  if (tenant === "error") {
    return (
      <div className="mx-auto max-w-6xl px-4 py-8">
        <div role="alert" className="banner-error">
          Couldn&apos;t load this tenant. Try again later.
        </div>
      </div>
    );
  }

  if (tenant === null) {
    return (
      <div className="mx-auto max-w-6xl px-4 py-8">
        <Link href="/tenants" className="text-sm text-cta hover:underline">
          ← Back to Tenants
        </Link>
        <p className="mt-4 text-sm text-slate-600">This tenant could not be found.</p>
      </div>
    );
  }

  const groupedPermissions = (permissionCatalog ?? []).reduce<Map<string, PermissionCatalogEntry[]>>(
    (groups, entry) => {
      const list = groups.get(entry.category) ?? [];
      list.push(entry);
      groups.set(entry.category, list);
      return groups;
    },
    new Map(),
  );

  return (
    <div className="mx-auto max-w-6xl">
      <Link
        href="/tenants"
        className="inline-flex items-center gap-1 text-sm text-slate-600 hover:text-primary"
      >
        <ArrowLeft className="h-4 w-4" />
        Back to Tenants
      </Link>

      <div className="mt-3 flex items-start justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold tracking-tight text-primary">{tenant.name}</h1>
          <p className="mt-1 text-sm text-slate-600">{tenant.subdomain}</p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant={statusBadgeVariant(tenant.status)}>{tenant.status}</Badge>
          {tenant.isArchived && <Badge variant="warning">Archived</Badge>}
          {tenant.isPendingDeletion && <Badge variant="warning">Pending Deletion</Badge>}
        </div>
      </div>

      <div className="mt-6 flex gap-1 border-b border-border">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setTab(t.id)}
            className={
              tab === t.id
                ? "border-b-2 border-cta px-4 py-2 text-sm font-medium text-primary"
                : "px-4 py-2 text-sm font-medium text-slate-600 hover:text-primary"
            }
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === "company" && (
        <div className="mt-6 max-w-xl space-y-4 rounded-lg border border-border p-5">
          <div>
            <div className="text-xs font-medium uppercase text-slate-500">Primary contact</div>
            <div className="mt-1 text-sm text-primary">{tenant.primaryContactName}</div>
            <div className="text-sm text-slate-600">{tenant.primaryContactEmail}</div>
          </div>
          <div>
            <div className="text-xs font-medium uppercase text-slate-500">Created</div>
            <div className="mt-1 text-sm text-primary">
              {new Date(tenant.createdAt).toLocaleDateString()}
            </div>
          </div>
        </div>
      )}

      {tab === "departments" && (
        <div className="mt-6">
          <div className="flex items-center justify-end">
            <Button type="button" onClick={openCreateDepartment}>
              New Department
            </Button>
          </div>
          <div className="mt-4 overflow-x-auto rounded-lg border border-border">
            {departments === null ? (
              <p className="p-4 text-sm text-slate-600">Loading…</p>
            ) : departments.length === 0 ? (
              <p className="p-4 text-sm text-slate-600">This tenant has no departments yet.</p>
            ) : (
              <table className="min-w-full divide-y divide-border text-sm">
                <thead className="bg-slate-50">
                  <tr>
                    <th scope="col" className="px-4 py-2 text-left font-medium text-slate-600">
                      Department
                    </th>
                    <th scope="col" className="px-4 py-2 text-left font-medium text-slate-600">
                      Members
                    </th>
                    <th scope="col" className="px-4 py-2 text-left font-medium text-slate-600">
                      Status
                    </th>
                    <th scope="col" className="px-4 py-2 text-left font-medium text-slate-600">
                      Manager
                    </th>
                    <th scope="col" className="px-4 py-2 text-left font-medium text-slate-600">
                      Assistant Manager
                    </th>
                    <th scope="col" className="px-4 py-2 text-right font-medium text-slate-600">
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody>{renderDepartmentRows(departments, null, 0, openEditDepartment)}</tbody>
              </table>
            )}
          </div>
        </div>
      )}

      {tab === "roles" && (
        <div className="mt-6">
          <div className="flex items-center justify-end">
            <Button type="button" onClick={openCreateRole}>
              New Role
            </Button>
          </div>
          <div className="mt-4 overflow-x-auto rounded-lg border border-border">
            {roles === null ? (
              <p className="p-4 text-sm text-slate-600">Loading…</p>
            ) : roles.length === 0 ? (
              <p className="p-4 text-sm text-slate-600">This tenant has no custom roles yet.</p>
            ) : (
              <table className="min-w-full divide-y divide-border text-sm">
                <thead className="bg-slate-50">
                  <tr>
                    <th scope="col" className="px-4 py-2 text-left font-medium text-slate-600">
                      Role
                    </th>
                    <th scope="col" className="px-4 py-2 text-left font-medium text-slate-600">
                      Type
                    </th>
                    <th scope="col" className="px-4 py-2 text-left font-medium text-slate-600">
                      Permissions
                    </th>
                    <th scope="col" className="px-4 py-2 text-left font-medium text-slate-600">
                      Members
                    </th>
                    <th scope="col" className="px-4 py-2 text-right font-medium text-slate-600">
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {roles.map((role) => (
                    <tr key={role.id}>
                      <td className="px-4 py-3 text-primary">
                        <div className="font-medium">{role.name}</div>
                        {role.description && (
                          <div className="text-xs text-slate-500">{role.description}</div>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <Badge variant={role.isSystem ? "neutral" : "accent"}>
                          {role.isSystem ? "System" : "Custom"}
                        </Badge>
                      </td>
                      <td className="px-4 py-3 text-secondary">{role.permissionKeys.length}</td>
                      <td className="px-4 py-3 text-secondary">{role.memberCount}</td>
                      <td className="px-4 py-3 text-right">
                        {!role.isSystem && (
                          <div className="flex justify-end gap-2">
                            <Button type="button" variant="outline" onClick={() => openEditRole(role)}>
                              Edit
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              onClick={() => {
                                setDeleteRoleTarget(role);
                                setDeleteRoleError(null);
                              }}
                            >
                              Delete
                            </Button>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      {tab === "members" && (
        <div className="mt-6">
          {inviteNotice && (
            <div role={inviteNotice.kind === "error" ? "alert" : "status"} className={`mb-4 ${inviteNotice.kind === "error" ? "banner-error" : "rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800"}`}>
              {inviteNotice.text}
            </div>
          )}
          <div className="flex items-start justify-between gap-4">
            <Input
              className="flex-1"
              placeholder="Search members…"
              value={memberSearch}
              onChange={(e) => {
                setMemberSearch(e.target.value);
                setMemberPage(1);
              }}
            />
            <Button type="button" variant="secondary" onClick={() => setBulkImportOpen(true)}>
              Import CSV
            </Button>
            <Button type="button" onClick={openAddMember}>
              Add Member
            </Button>
          </div>

          {resetError && (
            <div role="alert" className="banner-error mt-4">
              {resetError}
            </div>
          )}

          {members === null ? (
            <p className="mt-4 text-sm text-slate-600">Loading…</p>
          ) : members.members.length === 0 ? (
            <p className="mt-4 text-sm text-slate-600">No members found.</p>
          ) : (
            <div className="mt-4 overflow-x-auto rounded-lg border border-border">
              <table className="min-w-full divide-y divide-border text-sm">
                <thead className="bg-slate-50">
                  <tr>
                    <th scope="col" className="px-4 py-2 text-left font-medium text-slate-600">
                      Name
                    </th>
                    <th scope="col" className="px-4 py-2 text-left font-medium text-slate-600">
                      Email
                    </th>
                    <th scope="col" className="px-4 py-2 text-left font-medium text-slate-600">
                      Role
                    </th>
                    <th scope="col" className="px-4 py-2 text-left font-medium text-slate-600">
                      Department
                    </th>
                    <th scope="col" className="px-4 py-2 text-left font-medium text-slate-600">
                      Status
                    </th>
                    <th scope="col" className="px-4 py-2 text-right font-medium text-slate-600">
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {members.members.map((member) => (
                    <tr key={member.id}>
                      <td className="px-4 py-3 font-medium text-primary">{member.fullName}</td>
                      <td className="px-4 py-3 text-slate-600">{member.email}</td>
                      <td className="px-4 py-3 text-slate-600">{member.roleName}</td>
                      <td className="px-4 py-3 text-slate-600">{member.departmentName ?? "—"}</td>
                      <td className="px-4 py-3">
                        <Badge variant={member.accountStatus === "active" ? "success" : "accent"}>
                          {member.accountStatus}
                        </Badge>
                        {member.archived && (
                          <Badge variant="warning" className="ml-1">
                            Archived
                          </Badge>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="flex justify-end gap-2">
                          <Button type="button" variant="outline" onClick={() => openEditMember(member)}>
                            Edit
                          </Button>
                          {member.accountStatus === "invited" && !member.archived && (
                            <Button
                              type="button"
                              variant="outline"
                              isLoading={resendInviteMutation.isPending && resendInviteMutation.variables?.id === member.id}
                              disabled={resendInviteMutation.isPending}
                              onClick={() => {
                                setInviteNotice(null);
                                resendInviteMutation.mutate(member);
                              }}
                            >
                              Resend Invite
                            </Button>
                          )}
                          <Button
                            type="button"
                            variant="outline"
                            onClick={() => {
                              setResetTarget(member);
                              setResetError(null);
                            }}
                          >
                            Reset Password
                          </Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {members && (
            <Pagination
              className="mt-4"
              page={members.meta.page}
              pageSize={members.meta.pageSize}
              total={members.meta.total}
              onPageChange={setMemberPage}
            />
          )}
        </div>
      )}

      {tab === "forms" && (
        <div className="mt-6">
          <div className="flex items-center justify-between gap-4">
            <div>
              <label className="field-label" htmlFor="form-type-select">
                Form
              </label>
              <select
                id="form-type-select"
                className="field-input"
                value={selectedFormKey ?? ""}
                onChange={(e) => setSelectedFormKey(e.target.value)}
              >
                {(formDefinitions ?? []).map((def) => (
                  <option key={def.key} value={def.key}>
                    {def.name}
                  </option>
                ))}
              </select>
            </div>
            <Button type="button" onClick={openCreateField} disabled={!selectedFormKey}>
              New Field
            </Button>
          </div>

          <div className="mt-4 overflow-x-auto rounded-lg border border-border">
            {formFields === null ? (
              <p className="p-4 text-sm text-slate-600">Loading…</p>
            ) : formFields.length === 0 ? (
              <p className="p-4 text-sm text-slate-600">This form has no fields yet.</p>
            ) : (
              <table className="min-w-full divide-y divide-border text-sm">
                <thead className="bg-slate-50">
                  <tr>
                    <th scope="col" className="px-4 py-2 text-left font-medium text-slate-600">
                      Label
                    </th>
                    <th scope="col" className="px-4 py-2 text-left font-medium text-slate-600">
                      Type
                    </th>
                    <th scope="col" className="px-4 py-2 text-left font-medium text-slate-600">
                      Scope
                    </th>
                    <th scope="col" className="px-4 py-2 text-left font-medium text-slate-600">
                      Required
                    </th>
                    <th scope="col" className="px-4 py-2 text-right font-medium text-slate-600">
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {formFields.map((field) => (
                    <tr key={field.id}>
                      <td className="px-4 py-3 text-primary">{field.label}</td>
                      <td className="px-4 py-3 text-slate-600">{field.fieldType}</td>
                      <td className="px-4 py-3">
                        <Badge variant={field.scope === "tenant" ? "accent" : "neutral"}>{field.scope}</Badge>
                      </td>
                      <td className="px-4 py-3 text-slate-600">{field.isRequired ? "Yes" : "No"}</td>
                      <td className="px-4 py-3 text-right">
                        {field.scope === "tenant" && !field.isSystem && (
                          <div className="flex justify-end gap-2">
                            <Button type="button" variant="outline" onClick={() => openEditField(field)}>
                              Edit
                            </Button>
                            <Button type="button" variant="outline" onClick={() => archiveField(field)}>
                              Archive
                            </Button>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      {tab === "ai-usage" && (
        <div className="mt-6 space-y-6">
          {aiUsageQuery.isLoading && <p className="text-sm text-slate-600">Loading…</p>}
          {aiUsage && aiConfigForm && (
            <>
              <div className="rounded-lg border border-border p-4">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-sm text-slate-600">Current period ({aiUsage.periodStart} – {aiUsage.periodEnd})</p>
                    <p className="font-heading text-xl font-bold text-primary">
                      {aiUsage.tokensConsumed.toLocaleString()} tokens consumed
                      {aiUsage.tokensReserved > 0 ? ` (+${aiUsage.tokensReserved.toLocaleString()} in progress)` : ""}
                      {!aiUsage.unlimited ? ` of ${(aiUsage.tokenAllowance ?? 0).toLocaleString()}` : " (unlimited)"}
                    </p>
                    <p className="mt-1 text-sm text-slate-500">
                      Est. cost this period: {aiUsage.totalCostUsd === null ? "unknown" : `$${aiUsage.totalCostUsd.toFixed(4)}`}
                      {aiUsage.monetarySpendLimitUsd !== null ? ` of $${aiUsage.monetarySpendLimitUsd.toFixed(2)} limit` : ""}
                    </p>
                    <p className="mt-1 text-sm text-slate-500">
                      Video this month: ${aiUsage.videoCostUsd.toFixed(2)} spent across {aiUsage.videoJobs} {aiUsage.videoJobs === 1 ? "lesson" : "lessons"}
                      {aiUsage.videoBudgetUsd !== null
                        ? ` · $${aiUsage.videoCommittedUsd.toFixed(2)} of $${aiUsage.videoBudgetUsd.toFixed(2)} budget committed (incl. in-progress)`
                        : " · no budget set"}
                    </p>
                    {aiUsage.temporaryIncreaseTokens > 0 && aiUsage.temporaryIncreaseExpiresAt && (
                      <p className="mt-1 text-sm text-accent">
                        +{aiUsage.temporaryIncreaseTokens.toLocaleString()} temporary tokens, expires {new Date(aiUsage.temporaryIncreaseExpiresAt).toLocaleString()}
                      </p>
                    )}
                  </div>
                  <Badge variant={aiUsage.enforcementMode === "enforced" ? "warning" : "neutral"}>{aiUsage.enforcementMode}</Badge>
                </div>

                {aiUsage.breakdownByFeature.length > 0 && (
                  <div className="mt-4">
                    <p className="field-label">By feature</p>
                    <div className="mt-2 space-y-1">
                      {aiUsage.breakdownByFeature.map((row) => (
                        <div key={row.feature} className="flex items-center justify-between text-sm">
                          <span className="text-slate-600">{row.feature}</span>
                          <span className="font-medium text-primary">{row.tokens.toLocaleString()}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {aiUsage.breakdownByUser.length > 0 && (
                  <div className="mt-4">
                    <p className="field-label">By user</p>
                    <div className="mt-2 space-y-1">
                      {aiUsage.breakdownByUser.map((row) => (
                        <div key={row.userId ?? "unknown"} className="flex items-center justify-between text-sm">
                          <span className="text-slate-600">{row.userId ?? "Unknown"}</span>
                          <span className="font-medium text-primary">{row.tokens.toLocaleString()}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              <div className="rounded-lg border border-border p-4">
                <p className="font-heading text-sm font-bold tracking-wide text-primary uppercase">Configure AI usage</p>
                {aiConfigFormError && <p className="banner-error mt-3">{aiConfigFormError}</p>}
                <div className="mt-3 grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <label className="flex items-center gap-2 text-sm text-primary">
                    <input
                      type="checkbox"
                      checked={aiConfigForm.enabled}
                      onChange={(e) => setAiConfigForm({ ...aiConfigForm, enabled: e.target.checked })}
                    />
                    AI features enabled
                  </label>
                  <label className="flex items-center gap-2 text-sm text-primary">
                    <input
                      type="checkbox"
                      checked={aiConfigForm.unlimited}
                      onChange={(e) => setAiConfigForm({ ...aiConfigForm, unlimited: e.target.checked })}
                    />
                    Unlimited usage
                  </label>
                  <div>
                    <label className="field-label" htmlFor="ai-enforcement-mode">
                      Enforcement
                    </label>
                    <select
                      id="ai-enforcement-mode"
                      className="field-input"
                      value={aiConfigForm.enforcementMode}
                      onChange={(e) => setAiConfigForm({ ...aiConfigForm, enforcementMode: e.target.value as "tracking_only" | "enforced" })}
                    >
                      <option value="tracking_only">Tracking only (never blocks)</option>
                      <option value="enforced">Enforced (blocks once exhausted)</option>
                    </select>
                  </div>
                  <Input
                    label="Monthly token allowance"
                    type="number"
                    min={1}
                    disabled={aiConfigForm.unlimited}
                    value={aiConfigForm.tokenAllowance}
                    onChange={(e) => setAiConfigForm({ ...aiConfigForm, tokenAllowance: e.target.value })}
                  />
                  <Input
                    label="Monthly spending limit ($, optional)"
                    type="number"
                    step="any"
                    min={0}
                    value={aiConfigForm.monetarySpendLimitUsd}
                    onChange={(e) => setAiConfigForm({ ...aiConfigForm, monetarySpendLimitUsd: e.target.value })}
                  />
                  <Input
                    label="Monthly video budget ($, optional)"
                    type="number"
                    step="any"
                    min={0}
                    value={aiConfigForm.videoBudgetUsd}
                    onChange={(e) => setAiConfigForm({ ...aiConfigForm, videoBudgetUsd: e.target.value })}
                  />
                  <div>
                    <label className="field-label" htmlFor="ai-video-model">
                      Video model
                    </label>
                    <select id="ai-video-model" className="field-input" value={aiConfigForm.videoModel} onChange={(e) => setAiConfigForm({ ...aiConfigForm, videoModel: e.target.value })}>
                      <option value="">Platform default</option>
                      <option value="minimax-h3-max-turbo">MiniMax H3 Max Turbo — 768p (~$0.04/s)</option>
                      <option value="minimax-h3-max-turbo-480p">MiniMax H3 Max Turbo — 480p, cheapest (~$0.025/s)</option>
                      <option value="kling-2.5-turbo">Kling 2.5 Turbo Pro (image-to-video)</option>
                      <option value="hailuo-2.3">MiniMax Hailuo 2.3 Standard (image-to-video)</option>
                    </select>
                  </div>
                </div>
                <div className="mt-4">
                  <label className="field-label" htmlFor="ai-config-reason">
                    Reason (optional, recorded in the adjustment history below)
                  </label>
                  <textarea
                    id="ai-config-reason"
                    className="field-input"
                    rows={2}
                    value={aiConfigForm.reason}
                    onChange={(e) => setAiConfigForm({ ...aiConfigForm, reason: e.target.value })}
                  />
                </div>
                <div className="mt-4 flex justify-end">
                  <Button type="button" onClick={submitAiConfigForm} isLoading={aiConfigMutation.isPending}>
                    Save
                  </Button>
                </div>
              </div>

              {!aiUsage.unlimited && (
                <div className="rounded-lg border border-border p-4">
                  <p className="font-heading text-sm font-bold tracking-wide text-primary uppercase">Grant temporary increase</p>
                  <p className="mt-1 text-sm text-slate-500">Adds to this period's allowance only — reverts automatically once it expires.</p>
                  {temporaryIncreaseError && <p className="banner-error mt-3">{temporaryIncreaseError}</p>}
                  <div className="mt-3 grid grid-cols-1 gap-4 sm:grid-cols-3">
                    <Input
                      label="Extra tokens"
                      type="number"
                      min={1}
                      value={temporaryIncreaseForm.tokens}
                      onChange={(e) => setTemporaryIncreaseForm({ ...temporaryIncreaseForm, tokens: e.target.value })}
                    />
                    <Input
                      label="Expires in (hours)"
                      type="number"
                      min={1}
                      value={temporaryIncreaseForm.expiresInHours}
                      onChange={(e) => setTemporaryIncreaseForm({ ...temporaryIncreaseForm, expiresInHours: e.target.value })}
                    />
                    <Input
                      label="Reason (optional)"
                      value={temporaryIncreaseForm.reason}
                      onChange={(e) => setTemporaryIncreaseForm({ ...temporaryIncreaseForm, reason: e.target.value })}
                    />
                  </div>
                  <div className="mt-4 flex justify-end">
                    <Button type="button" variant="secondary" onClick={submitTemporaryIncreaseForm} isLoading={temporaryIncreaseMutation.isPending}>
                      Grant
                    </Button>
                  </div>
                </div>
              )}

              {aiUsage.history.length > 0 && (
                <div className="rounded-lg border border-border p-4">
                  <p className="font-heading text-sm font-bold tracking-wide text-primary uppercase">Monthly history</p>
                  <div className="mt-2 space-y-1">
                    {aiUsage.history.map((period) => (
                      <div key={period.periodStart} className="flex items-center justify-between text-sm">
                        <span className="text-slate-600">{period.periodStart}</span>
                        <span className="font-medium text-primary">
                          {period.tokensConsumed.toLocaleString()} {period.unlimited ? "tokens" : `/ ${(period.tokenAllowance ?? 0).toLocaleString()} tokens`}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {aiUsage.adjustments.length > 0 && (
                <div className="rounded-lg border border-border p-4">
                  <p className="font-heading text-sm font-bold tracking-wide text-primary uppercase">Adjustment history</p>
                  <div className="mt-2 space-y-2">
                    {aiUsage.adjustments.map((adj) => (
                      <div key={adj.id} className="text-sm text-slate-600">
                        <span>{new Date(adj.createdAt).toLocaleString()} — </span>
                        {adj.temporaryIncreaseTokens ? (
                          <span>
                            Temporary +{adj.temporaryIncreaseTokens.toLocaleString()} tokens, expires{" "}
                            {adj.temporaryIncreaseExpiresAt ? new Date(adj.temporaryIncreaseExpiresAt).toLocaleString() : "—"}
                          </span>
                        ) : (
                          <span>
                            {adj.previousUnlimited ? "unlimited" : (adj.previousAllowance ?? 0).toLocaleString()} → {adj.newUnlimited ? "unlimited" : (adj.newAllowance ?? 0).toLocaleString()}
                          </span>
                        )}
                        {adj.reason && <span className="italic"> ({adj.reason})</span>}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      <Modal
        open={resetTarget !== null}
        onClose={() => setResetTarget(null)}
        title="Reset Password"
      >
        {resetTarget && (
          <div className="space-y-4">
            <p className="text-sm text-slate-600">
              This generates a new password for <strong>{resetTarget.fullName}</strong> and signs
              them out of any active session immediately. No email is sent — you&apos;ll need to
              share the new password with them yourself.
            </p>
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => setResetTarget(null)}
                disabled={resetMutation.isPending}
              >
                Cancel
              </Button>
              <Button type="button" onClick={submitReset} isLoading={resetMutation.isPending}>
                Reset Password
              </Button>
            </div>
          </div>
        )}
      </Modal>

      <Modal
        open={resetResult !== null}
        onClose={() => {
          setResetResult(null);
          loadMembers();
        }}
        title="Password Reset"
      >
        {resetResult && (
          <div className="space-y-4">
            <p className="text-sm text-slate-600">
              New password for <strong>{resetResult.member.fullName}</strong>. This is shown only
              once — copy it now.
            </p>
            <div className="flex items-center gap-2 rounded-lg border border-border bg-slate-50 px-3 py-2 font-mono text-sm text-primary">
              {resetResult.password}
            </div>
            <div className="flex items-center justify-end gap-3">
              {copyState === "failed" && (
                <span className="text-xs text-red-600">Couldn&apos;t copy — select the text above manually.</span>
              )}
              <Button
                type="button"
                onClick={async () => {
                  const succeeded = await copyToClipboard(resetResult.password);
                  setCopyState(succeeded ? "copied" : "failed");
                }}
              >
                {copyState === "copied" ? "Copied!" : "Copy"}
              </Button>
            </div>
          </div>
        )}
      </Modal>

      <BulkImportModal
        open={bulkImportOpen}
        onClose={() => setBulkImportOpen(false)}
        api={{
          start: (rows) => startTenantBulkImport(tenantId, rows),
          poll: (jobId, onUpdate) => pollTenantBulkImportJob(tenantId, jobId, onUpdate),
        }}
        tenantCustomFields={(editMemberFieldsQuery.data ?? [])
          .filter((f) => !f.isSystem)
          .map((f) => ({ fieldKey: f.fieldKey, label: f.label, fieldType: f.fieldType, isRequired: f.isRequired }))}
        onImported={loadMembers}
      />

      <Modal open={addMemberOpen} onClose={() => setAddMemberOpen(false)} title="Add Member">
        <div className="space-y-4">
          {addMemberError && (
            <div role="alert" className="banner-error">
              {addMemberError}
            </div>
          )}
          <div>
            <label className="field-label" htmlFor="add-member-full-name">
              Full name
            </label>
            <Input
              id="add-member-full-name"
              value={addMemberForm.fullName}
              onChange={(e) => setAddMemberForm((f) => ({ ...f, fullName: e.target.value }))}
            />
          </div>
          <div>
            <label className="field-label" htmlFor="add-member-email">
              Email
            </label>
            <Input
              id="add-member-email"
              type="email"
              value={addMemberForm.email}
              onChange={(e) => setAddMemberForm((f) => ({ ...f, email: e.target.value }))}
            />
          </div>
          <div>
            <label className="field-label" htmlFor="add-member-role">
              Role
            </label>
            {roles !== null && roles.length === 0 ? (
              <p className="mt-1 text-sm text-slate-600">This tenant has no roles yet.</p>
            ) : (
              <select
                id="add-member-role"
                className="field-input"
                value={addMemberForm.roleId}
                onChange={(e) => setAddMemberForm((f) => ({ ...f, roleId: e.target.value }))}
              >
                <option value="">{roles === null ? "Loading…" : "— Select a role —"}</option>
                {(roles ?? []).map((role) => (
                  <option key={role.id} value={role.id}>
                    {role.name}
                  </option>
                ))}
              </select>
            )}
          </div>
          <div>
            <label className="field-label" htmlFor="add-member-department">
              Department (optional)
            </label>
            <select
              id="add-member-department"
              className="field-input"
              value={addMemberForm.departmentId}
              onChange={(e) => setAddMemberForm((f) => ({ ...f, departmentId: e.target.value }))}
            >
              <option value="">— None —</option>
              {(departments ?? [])
                .filter((d) => d.status === "active")
                .map((dept) => (
                  <option key={dept.id} value={dept.id}>
                    {dept.name}
                  </option>
                ))}
            </select>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => setAddMemberOpen(false)}
              disabled={addMemberMutation.isPending}
            >
              Cancel
            </Button>
            <Button
              type="button"
              onClick={submitAddMember}
              isLoading={addMemberMutation.isPending}
              disabled={
                !addMemberForm.fullName.trim() ||
                !addMemberForm.email.trim() ||
                !addMemberForm.roleId ||
                roles?.length === 0
              }
            >
              Add Member
            </Button>
          </div>
        </div>
      </Modal>

      {/* Spec 022 — Edit Member (reverses spec 020 FR-014) */}
      <Modal open={editMemberTarget !== null} onClose={() => setEditMemberTarget(null)} title="Edit Member">
        {editMemberTarget && (
          <div className="space-y-4">
            {editMemberError && (
              <div role="alert" className="banner-error">
                {editMemberError}
              </div>
            )}
            <div>
              <label className="field-label" htmlFor="edit-member-full-name">
                Full name
              </label>
              <Input
                id="edit-member-full-name"
                value={editMemberForm.fullName}
                onChange={(e) => setEditMemberForm((f) => ({ ...f, fullName: e.target.value }))}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="edit-member-role">
                Role
              </label>
              <select
                id="edit-member-role"
                className="field-input"
                value={editMemberForm.roleId}
                onChange={(e) => setEditMemberForm((f) => ({ ...f, roleId: e.target.value }))}
              >
                {(roles ?? []).map((role) => (
                  <option key={role.id} value={role.id}>
                    {role.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="field-label" htmlFor="edit-member-department">
                Department
              </label>
              <select
                id="edit-member-department"
                className="field-input"
                value={editMemberForm.departmentId}
                onChange={(e) => setEditMemberForm((f) => ({ ...f, departmentId: e.target.value }))}
              >
                <option value="">— None —</option>
                {(departments ?? [])
                  .filter((d) => d.status === "active")
                  .map((dept) => (
                    <option key={dept.id} value={dept.id}>
                      {dept.name}
                    </option>
                  ))}
              </select>
            </div>
            {editMemberFields === null ? (
              <p className="text-sm text-slate-600">Loading custom fields…</p>
            ) : (
              editMemberFields.filter((f) => !f.isSystem).map((field) => renderEditMemberCustomField(field))
            )}
            <label className="flex items-center gap-2 text-sm text-primary">
              <input
                type="checkbox"
                checked={editMemberForm.archived}
                onChange={(e) => setEditMemberForm((f) => ({ ...f, archived: e.target.checked }))}
              />
              Archived
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => setEditMemberTarget(null)}
                disabled={editMemberMutation.isPending}
              >
                Cancel
              </Button>
              <Button type="button" onClick={submitEditMember} isLoading={editMemberMutation.isPending}>
                Save
              </Button>
            </div>
          </div>
        )}
      </Modal>

      {/* Spec 022 — Create/Edit Role */}
      <Modal
        open={roleModalOpen !== null}
        onClose={() => setRoleModalOpen(null)}
        title={roleModalOpen?.mode === "create" ? "New Role" : "Edit Role"}
      >
        <div className="space-y-4">
          {roleFormError && (
            <div role="alert" className="banner-error">
              {roleFormError}
            </div>
          )}
          <div>
            <label className="field-label" htmlFor="role-name">
              Name
            </label>
            <Input
              id="role-name"
              value={roleForm.name}
              onChange={(e) => setRoleForm((f) => ({ ...f, name: e.target.value }))}
            />
          </div>
          <div>
            <label className="field-label" htmlFor="role-description">
              Description (optional)
            </label>
            <Input
              id="role-description"
              value={roleForm.description}
              onChange={(e) => setRoleForm((f) => ({ ...f, description: e.target.value }))}
            />
          </div>
          <div>
            <div className="field-label">Permissions</div>
            {permissionCatalog === null ? (
              <p className="mt-1 text-sm text-slate-600">Loading…</p>
            ) : (
              <div className="mt-2 max-h-64 space-y-3 overflow-y-auto rounded-lg border border-border p-3">
                {Array.from(groupedPermissions.entries()).map(([category, entries]) => (
                  <div key={category}>
                    <div className="text-xs font-medium uppercase text-slate-500">{category}</div>
                    <div className="mt-1 space-y-1">
                      {entries.map((entry) => (
                        <label key={entry.key} className="flex items-center gap-2 text-sm text-primary">
                          <input
                            type="checkbox"
                            checked={roleForm.permissionKeys.has(entry.key)}
                            onChange={() => togglePermission(entry.key)}
                          />
                          {entry.displayName}
                        </label>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => setRoleModalOpen(null)}
              disabled={roleFormMutation.isPending}
            >
              Cancel
            </Button>
            <Button
              type="button"
              onClick={submitRoleForm}
              isLoading={roleFormMutation.isPending}
              disabled={!roleForm.name.trim()}
            >
              Save
            </Button>
          </div>
        </div>
      </Modal>

      {/* Spec 022 — Delete Role */}
      <Modal open={deleteRoleTarget !== null} onClose={() => setDeleteRoleTarget(null)} title="Delete Role">
        {deleteRoleTarget && (
          <div className="space-y-4">
            {deleteRoleError && (
              <div role="alert" className="banner-error">
                {deleteRoleError}
              </div>
            )}
            <p className="text-sm text-slate-600">
              Delete <strong>{deleteRoleTarget.name}</strong>? This cannot be undone. If any member is
              still assigned to it, this will be rejected.
            </p>
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => setDeleteRoleTarget(null)}
                disabled={deleteRoleMutation.isPending}
              >
                Cancel
              </Button>
              <Button type="button" onClick={submitDeleteRole} isLoading={deleteRoleMutation.isPending}>
                Delete
              </Button>
            </div>
          </div>
        )}
      </Modal>

      {/* Spec 022 — Create/Edit Department */}
      <Modal
        open={departmentModalOpen !== null}
        onClose={() => setDepartmentModalOpen(null)}
        title={departmentModalOpen?.mode === "create" ? "New Department" : "Edit Department"}
      >
        <div className="space-y-4">
          {departmentFormError && (
            <div role="alert" className="banner-error">
              {departmentFormError}
            </div>
          )}
          <div>
            <label className="field-label" htmlFor="department-name">
              Name
            </label>
            <Input
              id="department-name"
              value={departmentForm.name}
              onChange={(e) => setDepartmentForm((f) => ({ ...f, name: e.target.value }))}
            />
          </div>
          <div>
            <label className="field-label" htmlFor="department-description">
              Description (optional)
            </label>
            <Input
              id="department-description"
              value={departmentForm.description}
              onChange={(e) => setDepartmentForm((f) => ({ ...f, description: e.target.value }))}
            />
          </div>
          <div>
            <label className="field-label" htmlFor="department-parent">
              Parent department (optional)
            </label>
            <select
              id="department-parent"
              className="field-input"
              value={departmentForm.parentDepartmentId}
              onChange={(e) => setDepartmentForm((f) => ({ ...f, parentDepartmentId: e.target.value }))}
            >
              <option value="">— None —</option>
              {(departments ?? [])
                .filter((d) => d.id !== departmentModalOpen?.departmentId)
                .map((dept) => (
                  <option key={dept.id} value={dept.id}>
                    {dept.name}
                  </option>
                ))}
            </select>
          </div>
          <div>
            <label className="field-label" htmlFor="department-status">
              Status
            </label>
            <select
              id="department-status"
              className="field-input"
              value={departmentForm.status}
              onChange={(e) =>
                setDepartmentForm((f) => ({ ...f, status: e.target.value as "active" | "archived" }))
              }
            >
              <option value="active">Active</option>
              <option value="archived">Archived</option>
            </select>
          </div>
          <div>
            <label className="field-label" htmlFor="department-manager">
              Manager (optional)
            </label>
            <select
              id="department-manager"
              className="field-input"
              value={departmentForm.managerId}
              onChange={(e) => setDepartmentForm((f) => ({ ...f, managerId: e.target.value }))}
            >
              <option value="">— None —</option>
              {(members?.members ?? []).map((m) => (
                <option key={m.id} value={m.id}>
                  {m.fullName}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="field-label" htmlFor="department-assistant-manager">
              Assistant Manager (optional)
            </label>
            <select
              id="department-assistant-manager"
              className="field-input"
              value={departmentForm.assistantManagerId}
              onChange={(e) => setDepartmentForm((f) => ({ ...f, assistantManagerId: e.target.value }))}
            >
              <option value="">— None —</option>
              {(members?.members ?? []).map((m) => (
                <option key={m.id} value={m.id}>
                  {m.fullName}
                </option>
              ))}
            </select>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => setDepartmentModalOpen(null)}
              disabled={departmentFormMutation.isPending}
            >
              Cancel
            </Button>
            <Button
              type="button"
              onClick={submitDepartmentForm}
              isLoading={departmentFormMutation.isPending}
              disabled={!departmentForm.name.trim()}
            >
              Save
            </Button>
          </div>
        </div>
      </Modal>

      {/* Spec 022 — Create/Edit Custom Field (Forms tab) */}
      <Modal
        open={fieldModalOpen !== null}
        onClose={() => setFieldModalOpen(null)}
        title={fieldModalOpen?.mode === "create" ? "New Field" : "Edit Field"}
      >
        <div className="space-y-4">
          {fieldFormError && (
            <div role="alert" className="banner-error">
              {fieldFormError}
            </div>
          )}
          <div>
            <label className="field-label" htmlFor="field-label">
              Label
            </label>
            <Input
              id="field-label"
              value={fieldForm.label}
              onChange={(e) => setFieldForm((f) => ({ ...f, label: e.target.value }))}
            />
          </div>
          {fieldModalOpen?.mode === "create" && (
            <div>
              <label className="field-label" htmlFor="field-key">
                Field key (optional — derived from label if blank)
              </label>
              <Input
                id="field-key"
                value={fieldForm.fieldKey}
                onChange={(e) => setFieldForm((f) => ({ ...f, fieldKey: e.target.value }))}
              />
            </div>
          )}
          <div>
            <label className="field-label" htmlFor="field-type">
              Type
            </label>
            <select
              id="field-type"
              className="field-input"
              value={fieldForm.fieldType}
              onChange={(e) => setFieldForm((f) => ({ ...f, fieldType: e.target.value as FieldType }))}
            >
              {FIELD_TYPES.map((ft) => (
                <option key={ft} value={ft}>
                  {ft}
                </option>
              ))}
            </select>
          </div>
          {(fieldForm.fieldType === "select" || fieldForm.fieldType === "multiselect") && (
            <div>
              <label className="field-label" htmlFor="field-options">
                Options (comma-separated)
              </label>
              <Input
                id="field-options"
                value={fieldForm.options}
                onChange={(e) => setFieldForm((f) => ({ ...f, options: e.target.value }))}
              />
            </div>
          )}
          <label className="flex items-center gap-2 text-sm text-primary">
            <input
              type="checkbox"
              checked={fieldForm.isRequired}
              onChange={(e) => setFieldForm((f) => ({ ...f, isRequired: e.target.checked }))}
            />
            Required
          </label>
          <div className="flex justify-end gap-2 pt-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => setFieldModalOpen(null)}
              disabled={fieldFormMutation.isPending}
            >
              Cancel
            </Button>
            <Button
              type="button"
              onClick={submitFieldForm}
              isLoading={fieldFormMutation.isPending}
              disabled={!fieldForm.label.trim()}
            >
              Save
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
