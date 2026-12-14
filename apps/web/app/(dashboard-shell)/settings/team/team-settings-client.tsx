"use client";

import { createContext, useContext, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode, type Dispatch, type SetStateAction } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { MoreHorizontal, X } from "lucide-react";
import { Button, Input, Card, Badge, PageHeader, Pagination, Drawer } from "@tm/ui";
import PhoneInput from "@/app/_shared/sign-in/phone-input";
import { FormRenderer, useEffectiveForm, type FieldRendererProps } from "@tm/form-builder";
import { startBulkImport, fetchProcessingBulkImportJobs, pollBulkImportJob, fetchInviteSmsAvailable, downloadBulkImportErrorReport, type BulkImportResultRow } from "@/lib/team-bulk-import";
import { requestFieldAssist } from "@/lib/ai-field-assist";
import BulkImportModal from "@/app/_shared/team-bulk-import-modal";

/** "Send N invite emails serially in one request" fix — what a reload (or a fresh browser session
 * entirely) landing back on this list page can discover about a bulk import that was still running
 * when the admin left: still going (with live progress), or finished (with a created/failed summary
 * and a way to see what went wrong). `null` means there's nothing to show — either no import was ever
 * processing, or the admin dismissed the banner. */
type BulkImportBannerState =
  | { kind: "processing"; total: number; processed: number }
  | { kind: "completed"; created: number; failed: number; results: BulkImportResultRow[] };

const API_BASE = "/tenant-api/tenant-auth";
const TENANT_API_BASE = "/tenant-api/tenant";
const PAGE_SIZE = 25;

interface DepartmentOption {
  id: string;
  name: string;
  status: "active" | "archived";
  parentDepartmentId: string | null;
}

interface RoleOption {
  id: string;
  name: string;
}

// Spec 013, research.md §3 — GET /tenant/departments returns flat rows with parentDepartmentId but
// no precomputed hierarchy path string; this walks the already-fetched flat list to build one
// (e.g. "Engineering > Backend"), mirroring the ancestor-walking technique Department's own screen
// already uses for a related purpose (custom-fields-render-merge-order-style search-with-ancestors).
function departmentPath(departmentId: string, allDepartments: DepartmentOption[]): string {
  const byId = new Map(allDepartments.map((d) => [d.id, d]));
  const segments: string[] = [];
  let current: DepartmentOption | undefined = byId.get(departmentId);
  while (current) {
    segments.unshift(current.name);
    current = current.parentDepartmentId ? byId.get(current.parentDepartmentId) : undefined;
  }
  return segments.join(" > ");
}

interface MemberRow {
  id: string;
  fullName: string;
  /** Phone-only members have no email. */
  email: string | null;
  phone: string | null;
  phoneVerified: boolean;
  avatarUrl: string | null;
  roleId: string;
  roleName: string;
  departmentId: string | null;
  departmentName: string | null;
  accountStatus: "invited" | "active";
  isArchived: boolean;
  invitedByName: string | null;
  invitedAt: string;
}

interface MemberListMeta {
  page: number;
  pageSize: number;
  total: number;
  reason: "no_department_assigned" | null;
}

function MemberAvatar({ fullName, avatarUrl }: { fullName: string; avatarUrl?: string | null }) {
  if (avatarUrl) {
    // eslint-disable-next-line @next/next/no-img-element -- presigned R2 URL, no next/image domain config for it
    return <img src={avatarUrl} alt="" className="shell-profile-avatar h-8 w-8 rounded-full object-cover" />;
  }
  return <span className="shell-profile-avatar">{fullName.charAt(0).toUpperCase()}</span>;
}

// Spec 013 (Add/Edit Team Member) — the Role and Department fields are required to be searchable,
// not a plain <select> (which is all this codebase had before); no combobox primitive exists yet
// anywhere in packages/ui, so this is a small, local, first-use component (same precedent as
// RowActionsMenu — built per-screen before any generalization).
function SearchableSelect({
  value,
  onChange,
  options,
  placeholder,
  allowClear,
}: {
  value: string;
  onChange: (id: string) => void;
  options: { id: string; label: string }[];
  placeholder: string;
  allowClear?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const selected = options.find((o) => o.id === value);
  const filtered = options.filter((o) => o.label.toLowerCase().includes(query.toLowerCase()));

  return (
    <div className="relative">
      <input
        className="field-input"
        placeholder={placeholder}
        value={open ? query : (selected?.label ?? "")}
        onFocus={() => {
          setOpen(true);
          setQuery("");
        }}
        onClick={() => {
          // A click while the input already has DOM focus (e.g. re-clicking right after picking
          // an option) never fires `onFocus` again, since focus never actually left the element —
          // only closing the dropdown. Reopen here too, but only reset the query on the transition
          // into open, so clicking to reposition the cursor mid-search doesn't clear it.
          if (!open) {
            setOpen(true);
            setQuery("");
          }
        }}
        onChange={(e) => setQuery(e.target.value)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
      />
      {open && (
        <div className="absolute z-10 mt-1 max-h-48 w-full overflow-y-auto rounded-lg border border-border bg-white shadow-card-md">
          {allowClear && (
            <button
              type="button"
              className="block w-full cursor-pointer px-3 py-2 text-left text-sm italic text-slate-400 hover:bg-slate-50"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                onChange("");
                setOpen(false);
              }}
            >
              — None —
            </button>
          )}
          {filtered.length === 0 ? (
            <div className="px-3 py-2 text-sm text-slate-400">No matches</div>
          ) : (
            filtered.map((o) => (
              <button
                key={o.id}
                type="button"
                className="block w-full cursor-pointer px-3 py-2 text-left text-sm hover:bg-slate-50"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  onChange(o.id);
                  setOpen(false);
                }}
              >
                {o.label}
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}

interface MemberFormFieldState {
  formFullName: string;
  setFormFullName: Dispatch<SetStateAction<string>>;
  formEmail: string;
  setFormEmail: Dispatch<SetStateAction<string>>;
  formRoleId: string;
  setFormRoleId: Dispatch<SetStateAction<string>>;
  formDepartmentId: string;
  setFormDepartmentId: Dispatch<SetStateAction<string>>;
  editingMemberId: string | null;
  formPhone: string;
  setFormPhone: Dispatch<SetStateAction<string>>;
  editOriginalPhone: string;
  editPhoneVerified: boolean;
  phoneResend: ReactNode;
  roleOptions: RoleOption[];
  activeDepartmentOptions: DepartmentOption[];
  allDepartments: DepartmentOption[];
}

/** Backs Member's `fieldRenderers` overrides (spec FR-029) — Full name/Email/Role/Department all
 * need feature-specific behavior a generic input can't provide (Role/Department are searchable
 * comboboxes; Email is disabled once editing). Module-level context, not props recreated inline,
 * so these components' identities stay stable across renders (see the equivalent note in
 * department-settings-client.tsx — inline component definitions would remount on every
 * keystroke). */
const MemberFieldContext = createContext<MemberFormFieldState | null>(null);

function useMemberFieldContext(): MemberFormFieldState {
  const ctx = useContext(MemberFieldContext);
  if (!ctx) throw new Error("Member field renderers must be used inside MemberFieldContext");
  return ctx;
}

function FullNameField({ error }: FieldRendererProps) {
  const { formFullName, setFormFullName } = useMemberFieldContext();
  return <Input label="Full name" required error={error} value={formFullName} onChange={(e) => setFormFullName(e.target.value)} />;
}

function MemberEmailField({ error }: FieldRendererProps) {
  const { formEmail, setFormEmail, editingMemberId } = useMemberFieldContext();
  return (
    <Input
      label="Email"
      type="email"
      error={error}
      disabled={!!editingMemberId}
      hint={editingMemberId ? "Email can't be changed here." : "Optional if you add a phone number below."}
      value={formEmail}
      onChange={(e) => setFormEmail(e.target.value)}
    />
  );
}

function RoleField() {
  const { formRoleId, setFormRoleId, roleOptions } = useMemberFieldContext();
  return (
    <div>
      <label className="field-label" htmlFor="roleId">
        Role
      </label>
      <SearchableSelect value={formRoleId} onChange={setFormRoleId} options={roleOptions.map((r) => ({ id: r.id, label: r.name }))} placeholder="Search roles…" />
    </div>
  );
}

function DepartmentField() {
  const { formDepartmentId, setFormDepartmentId, activeDepartmentOptions, allDepartments } = useMemberFieldContext();
  return (
    <div>
      <label className="field-label" htmlFor="departmentId">
        Department
      </label>
      <SearchableSelect
        value={formDepartmentId}
        onChange={setFormDepartmentId}
        options={activeDepartmentOptions.map((d) => ({ id: d.id, label: departmentPath(d.id, allDepartments) }))}
        placeholder="Search departments…"
        allowClear
      />
    </div>
  );
}

// The member's one phone number: it is also their sign-in number. Unverified numbers can be edited
// (and trigger the text invite for members who haven't set a password); once verified, only the member
// can change it from their own profile — same as email.
function MemberPhoneField({ field, error }: FieldRendererProps) {
  const { formPhone, setFormPhone, editingMemberId, editPhoneVerified, formEmail, phoneResend } = useMemberFieldContext();
  if (editingMemberId && editPhoneVerified) {
    return (
      <Input
        label={field.label}
        disabled
        value={formPhone}
        onChange={() => {}}
        hint="Verified. Only the member can change it, from their own profile."
      />
    );
  }
  return (
    <div>
      <PhoneInput
        id={`member-field-${field.fieldKey}`}
        label={field.label}
        optional={!!formEmail.trim() || !!editingMemberId || !field.isRequired}
        value={formPhone}
        onChange={setFormPhone}
        error={error}
      />
      {phoneResend}
    </div>
  );
}

/** Keeps the profile's displayed "Phone Number" value equal to the sign-in number. */
function withPhoneValue(values: Record<string, unknown>, phone: string): Record<string, unknown> {
  return phone ? { ...values, phone_number: phone } : values;
}

const MEMBER_FIELD_RENDERERS: Record<string, ComponentType<FieldRendererProps>> = {
  phone_number: MemberPhoneField,
  full_name: FullNameField,
  email: MemberEmailField,
  role_id: RoleField,
  department_id: DepartmentField,
};

const ROW_ACTIONS_MENU_WIDTH = 150;
const ROW_ACTIONS_MENU_HEIGHT = 120;

// Mirrors settings/forms's own FieldRowActionsMenu (portal-based, click-outside-to-close).
// Archiving is hidden entirely for the caller's own row — mirrors the server-side self-archive
// guard (tenant-team-routes.ts) with a matching UX affordance, not just a 422 after the fact.
function RowActionsMenu({
  onEdit,
  onToggleArchive,
  onResendInvite,
  isArchived,
  isSelf,
}: {
  onEdit: () => void;
  onResendInvite?: () => void;
  onToggleArchive: () => void;
  isArchived: boolean;
  isSelf: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function handleClickOutside(event: MouseEvent) {
      const target = event.target as Node;
      if (
        buttonRef.current &&
        !buttonRef.current.contains(target) &&
        menuRef.current &&
        !menuRef.current.contains(target)
      ) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [open]);

  function toggleOpen() {
    if (!open && buttonRef.current) {
      const rect = buttonRef.current.getBoundingClientRect();
      const spaceBelow = window.innerHeight - rect.bottom;
      const top = spaceBelow < ROW_ACTIONS_MENU_HEIGHT ? rect.top - ROW_ACTIONS_MENU_HEIGHT : rect.bottom + 4;
      const left = rect.right - ROW_ACTIONS_MENU_WIDTH;
      setPosition({ top, left });
    }
    setOpen((prev) => !prev);
  }

  return (
    <div data-row-actions>
      <button
        ref={buttonRef}
        type="button"
        className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-secondary hover:bg-slate-50 hover:text-primary"
        aria-label="Member actions"
        onClick={toggleOpen}
      >
        <MoreHorizontal className="h-4 w-4" />
      </button>
      {open &&
        position &&
        createPortal(
          <div
            ref={menuRef}
            data-row-actions
            style={{ top: position.top, left: position.left, width: ROW_ACTIONS_MENU_WIDTH }}
            className="fixed z-50 rounded-lg border border-border bg-white py-1 shadow-card-md"
          >
            <button
              type="button"
              className="block w-full cursor-pointer px-3 py-2 text-left text-sm text-secondary hover:bg-slate-50 hover:text-primary"
              onClick={() => {
                setOpen(false);
                onEdit();
              }}
            >
              Edit
            </button>
            {onResendInvite && (
              <button
                type="button"
                className="block w-full cursor-pointer px-3 py-2 text-left text-sm text-secondary hover:bg-slate-50 hover:text-primary"
                onClick={() => {
                  setOpen(false);
                  onResendInvite();
                }}
              >
                Resend invite
              </button>
            )}
            {!isSelf && (
              <button
                type="button"
                className={
                  isArchived
                    ? "block w-full cursor-pointer px-3 py-2 text-left text-sm text-secondary hover:bg-slate-50 hover:text-primary"
                    : "block w-full cursor-pointer px-3 py-2 text-left text-sm text-red-600 hover:bg-red-50"
                }
                onClick={() => {
                  setOpen(false);
                  onToggleArchive();
                }}
              >
                {isArchived ? "Un-archive" : "Archive"}
              </button>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}

export default function TeamSettingsClient({
  subdomain,
  currentUserId,
  canViewAll,
  canAddMember,
  canManageMembers,
}: {
  subdomain: string;
  currentUserId: string;
  canViewAll: boolean;
  canAddMember: boolean;
  canManageMembers: boolean;
}) {
  const queryClient = useQueryClient();
  const router = useRouter();

  const departmentsQuery = useQuery({
    queryKey: ["team-departments", subdomain],
    queryFn: async () => {
      const res = await fetch(`${TENANT_API_BASE}/departments?subdomain=${encodeURIComponent(subdomain)}`, {
        credentials: "include",
      });
      const json = (res.ok ? await res.json() : { data: [] }) as { data: DepartmentOption[] };
      return json.data;
    },
  });
  const allDepartments = departmentsQuery.data ?? [];
  const activeDepartmentOptions = allDepartments.filter((d) => d.status === "active");

  const rolesQuery = useQuery({
    queryKey: ["team-roles", subdomain],
    queryFn: async () => {
      const res = await fetch(`${TENANT_API_BASE}/roles?subdomain=${encodeURIComponent(subdomain)}`, {
        credentials: "include",
      });
      const json = (res.ok ? await res.json() : { data: [] }) as { data: RoleOption[] };
      return json.data;
    },
  });
  const roleOptions = rolesQuery.data ?? [];

  // Directory (spec 012, User Story 1)
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [departmentFilter, setDepartmentFilter] = useState("");
  const [includeArchived, setIncludeArchived] = useState(false);
  const [page, setPage] = useState(1);
  const [listError, setListError] = useState<string | null>(null);

  // Form Builder spec (033) — the effective form (system + platform + tenant fields, merged and
  // ordered) replaces the old `GET /form-fields?formKey=member` fetch. `full_name`/`email`/
  // `role_id`/`department_id` are `isSystem` rows this page still renders with dedicated
  // controls (via `MEMBER_FIELD_RENDERERS`, spec FR-029); only real tenant custom fields render
  // generically.
  const { form: loadedMemberForm } = useEffectiveForm("member", subdomain);
  // Email is optional when a phone number is given (checked in handleFormSubmit), so don't let the generic
  // required-field check block an email-less submit.
  const memberEffectiveForm = useMemo(
    () =>
      loadedMemberForm
        ? {
            ...loadedMemberForm,
            steps: loadedMemberForm.steps.map((step) => ({
              ...step,
              sections: step.sections.map((section) => ({
                ...section,
                fields: section.fields.map((f) => (f.fieldKey === "email" ? { ...f, isRequired: false } : f)),
              })),
            })),
          }
        : loadedMemberForm,
    [loadedMemberForm],
  );
  const layoutFields = memberEffectiveForm?.steps.flatMap((step) => step.sections.flatMap((section) => section.fields)) ?? [];
  const tenantCustomFields = layoutFields.filter((f) => !f.isSystem);

  // Create/Edit form drawer (spec 013) — one shared drawer for both creating a member (spec
  // Assumptions/FR-018) and editing an existing one (spec 013 US2); `editingMemberId === null` means
  // create mode.
  const [bulkImportOpen, setBulkImportOpen] = useState(false);
  const [importBanner, setImportBanner] = useState<BulkImportBannerState | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [editingMemberId, setEditingMemberId] = useState<string | null>(null);
  const [formFullName, setFormFullName] = useState("");
  const [formEmail, setFormEmail] = useState("");
  // Optional sign-in phone (E.164, create only) — recorded unverified; the member proves it from their own profile.
  const [formPhone, setFormPhone] = useState("");
  // Edit mode: the number on file, so we only send `phone` when it changed, and whether it's verified (then it's
  // read-only here — only the member can change a verified number).
  const [editOriginalPhone, setEditOriginalPhone] = useState("");
  const [editPhoneVerified, setEditPhoneVerified] = useState(false);
  const [saveNotice, setSaveNotice] = useState<{ tone: "info" | "warn"; text: string } | null>(null);
  const [resendState, setResendState] = useState<"idle" | "sending" | "sent" | "error">("idle");
  const [formRoleId, setFormRoleId] = useState("");
  const [formDepartmentId, setFormDepartmentId] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  // The tenant's own "member" custom fields, rendered by `<FormRenderer>` alongside the fixed
  // system fields above, in the merged order `useEffectiveForm("member", subdomain)` returns.
  const [formCustomFieldValues, setFormCustomFieldValues] = useState<Record<string, unknown>>({});
  const [formCustomFieldErrors, setFormCustomFieldErrors] = useState<Record<string, string>>({});

  const editMemberCustomFieldValuesQuery = useQuery({
    queryKey: ["member-custom-field-values", editingMemberId, subdomain],
    queryFn: async () => {
      const res = await fetch(
        `${TENANT_API_BASE}/custom-field-values?formKey=member&entityId=${editingMemberId}&subdomain=${encodeURIComponent(subdomain)}`,
        { credentials: "include" },
      );
      const json = (res.ok ? await res.json() : { data: {} }) as { data: Record<string, unknown> };
      return json.data;
    },
    enabled: !!editingMemberId,
  });

  useEffect(() => {
    if (editingMemberId && editMemberCustomFieldValuesQuery.data) {
      // Older data can hold a numeric value for a text field (e.g. a phone typed as digits). Normalise to text so the
      // untouched value passes the "must be text" check on save instead of blocking it.
      const loaded = { ...editMemberCustomFieldValuesQuery.data };
      for (const field of tenantCustomFields) {
        if (field.fieldType === "text" && typeof loaded[field.fieldKey] === "number") loaded[field.fieldKey] = String(loaded[field.fieldKey]);
      }
      setFormCustomFieldValues(loaded);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editMemberCustomFieldValuesQuery.data]);

  function openCreateForm() {
    setEditingMemberId(null);
    setFormFullName("");
    setFormEmail("");
    setFormPhone("");
    setEditOriginalPhone("");
    setEditPhoneVerified(false);
    setResendState("idle");
    setFormRoleId("");
    setFormDepartmentId("");
    setFormCustomFieldValues({});
    setFormCustomFieldErrors({});
    setFormError(null);
    setFormOpen(true);
  }

  // Spec 013 US2 — pre-filled with the member's current values (never a blank form for an edit),
  // reusing the same shared form the create flow uses.
  function openEditForm(member: MemberRow) {
    setEditingMemberId(member.id);
    setFormFullName(member.fullName);
    setFormEmail(member.email ?? "");
    setFormPhone(member.phone ?? "");
    setEditOriginalPhone(member.phone ?? "");
    setEditPhoneVerified(member.phoneVerified);
    setResendState("idle");
    setFormRoleId(member.roleId);
    setFormDepartmentId(member.departmentId ?? "");
    setFormCustomFieldValues({});
    setFormCustomFieldErrors({});
    setFormError(null);
    setFormOpen(true);
  }

  function validateFormCustomFields(): boolean {
    const errors: Record<string, string> = {};
    for (const field of tenantCustomFields) {
      const value = field.fieldKey === "phone_number" ? formPhone : formCustomFieldValues[field.fieldKey];
      const isEmpty = value === undefined || value === null || value === "";
      if (isEmpty) {
        if (field.isRequired) {
          errors[field.fieldKey] = `${field.label} is required`;
        }
        continue;
      }
      if (field.fieldType === "number" && typeof value !== "number") {
        errors[field.fieldKey] = `${field.label} must be a number`;
      }
    }
    setFormCustomFieldErrors(errors);
    return Object.keys(errors).length === 0;
  }

  // FormRenderer needs one flat `values` object keyed by `fieldKey` (mirrors Department's
  // `rendererValues`) — system field values live in the page's own `formFullName`/`formEmail`/
  // `formRoleId`/`formDepartmentId` state (owned via `MEMBER_FIELD_RENDERERS` below), custom
  // field values in `formCustomFieldValues`.
  const memberRendererValues = {
    full_name: formFullName,
    email: formEmail,
    role_id: formRoleId,
    department_id: formDepartmentId,
    ...formCustomFieldValues,
    phone_number: formPhone,
  };

  function handleMemberFieldChange(fieldKey: string, value: unknown) {
    setFormCustomFieldValues((v) => ({ ...v, [fieldKey]: value }));
  }

  const resendButton =
    editingMemberId && !editPhoneVerified && editOriginalPhone && formPhone === editOriginalPhone ? (
      <button
        type="button"
        className="mt-2 text-sm font-medium text-cta hover:text-cta-hover disabled:text-slate-400"
        disabled={resendState === "sending"}
        onClick={async () => {
          setResendState("sending");
          try {
            const r = await fetch(`${TENANT_API_BASE}/team/${editingMemberId}/resend-phone-invite?subdomain=${encodeURIComponent(subdomain)}`, {
              method: "POST",
              credentials: "include",
            });
            setResendState(r.ok ? "sent" : "error");
          } catch {
            setResendState("error");
          }
        }}
      >
        {resendState === "sent" ? "Text sent" : resendState === "error" ? "Couldn't send — try again" : "Resend text invite"}
      </button>
    ) : null;

  // The phone field lives in the General form; if an admin removed it from the form layout, keep a
  // standalone input so a sign-in number can still be set.
  const formHasPhoneField = layoutFields.some((f) => f.fieldKey === "phone_number");

  const memberFieldContextValue: MemberFormFieldState = {
    formFullName,
    setFormFullName,
    formEmail,
    setFormEmail,
    formRoleId,
    setFormRoleId,
    formDepartmentId,
    setFormDepartmentId,
    editingMemberId,
    formPhone,
    setFormPhone,
    editOriginalPhone,
    editPhoneVerified,
    phoneResend: resendButton,
    roleOptions,
    activeDepartmentOptions,
    allDepartments,
  };

  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      setPage(1);
      setDebouncedSearch(search);
    }, 300);
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [search]);

  useEffect(() => {
    setPage(1);
  }, [departmentFilter]);

  const membersQuery = useQuery({
    queryKey: ["team-members", subdomain, page, debouncedSearch, departmentFilter, includeArchived],
    queryFn: async () => {
      const params = new URLSearchParams({
        subdomain,
        page: String(page),
        pageSize: String(PAGE_SIZE),
      });
      if (debouncedSearch) params.set("search", debouncedSearch);
      if (canViewAll && departmentFilter) params.set("departmentId", departmentFilter);
      if (includeArchived) params.set("includeArchived", "true");

      const res = await fetch(`${TENANT_API_BASE}/team?${params.toString()}`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to load team members");
      return (await res.json()) as { data: MemberRow[]; meta: MemberListMeta };
    },
  });
  const members = membersQuery.data?.data ?? null;
  const meta = membersQuery.data?.meta ?? null;

  useEffect(() => {
    if (membersQuery.isError) setListError("Couldn't load team members. Try again.");
  }, [membersQuery.isError]);

  function reloadMembers() {
    queryClient.invalidateQueries({ queryKey: ["team-members", subdomain] });
  }

  // On mount only — picks a still-running bulk import back up (started via `bulk-import-modal.tsx`,
  // possibly in a tab/session that's now gone, or simply closed by the admin — the job survives that)
  // so a reload never silently loses track of it. Tenant-scoped, not scoped to `currentUserId`: an
  // import another admin started still affects the same list everyone managing the team is looking
  // at. Refetches the member list as `processedRows` advances so newly created members appear without
  // a manual refresh.
  useEffect(() => {
    if (!canAddMember) return;
    let cancelled = false;
    (async () => {
      let jobs;
      try {
        jobs = await fetchProcessingBulkImportJobs(subdomain);
      } catch {
        // Best-effort — if the pending-jobs check itself fails (e.g. a network hiccup), just skip the
        // banner; nothing was lost, a finished import still shows up in the member list normally.
        return;
      }
      const job = jobs[0];
      if (!job || cancelled) return;

      let lastProcessed = job.processedRows;
      setImportBanner({ kind: "processing", total: job.totalRows, processed: job.processedRows });
      try {
        const finalJob = await pollBulkImportJob(job.id, subdomain, (update) => {
          if (cancelled) return;
          setImportBanner({ kind: "processing", total: update.totalRows, processed: update.processedRows });
          if (update.processedRows > lastProcessed) {
            lastProcessed = update.processedRows;
            reloadMembers();
          }
        });
        if (cancelled) return;
        const created = finalJob.results.filter((r) => r.status === "created").length;
        setImportBanner({ kind: "completed", created, failed: finalJob.results.length - created, results: finalJob.results });
        reloadMembers();
      } catch {
        // Polling itself timed out client-side (see POLL_TIMEOUT_MS) — the job keeps running
        // server-side regardless; just stop showing progress rather than surfacing a misleading
        // "failed" state for something that hasn't actually failed.
        if (!cancelled) setImportBanner(null);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggleArchiveMutation = useMutation({
    mutationFn: async (member: MemberRow) => {
      const res = await fetch(`${TENANT_API_BASE}/team/${member.id}?subdomain=${encodeURIComponent(subdomain)}`, {
        method: "PATCH",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ archived: !member.isArchived }),
      });
      if (!res.ok) {
        const json = (await res.json().catch(() => null)) as { message?: string } | null;
        throw new Error(json?.message ?? "Couldn't update this team member. Try again.");
      }
    },
    onSuccess: () => {
      setListError(null);
      reloadMembers();
    },
    onError: (err: Error) => setListError(err.message),
  });

  async function handleResendInvite(member: MemberRow) {
    setListError(null);
    setSaveNotice(null);
    try {
      const res = await fetch(`${TENANT_API_BASE}/team/${member.id}/resend-invite?subdomain=${encodeURIComponent(subdomain)}`, {
        method: "POST",
        credentials: "include",
      });
      const json = (await res.json().catch(() => null)) as { message?: string; data?: { email: string; sms: string } } | null;
      if (!res.ok) {
        setListError(json?.message ?? "Couldn't resend the invitation. Try again.");
        return;
      }
      const sent = [json?.data?.email === "sent" ? "email" : null, json?.data?.sms === "sent" ? "text message" : null].filter(Boolean).join(" and ");
      const failed = json?.data?.email === "failed" || (json?.data?.sms && !["sent", "not_applicable"].includes(json.data.sms));
      setSaveNotice(
        failed
          ? { tone: "warn", text: `Invitation resent by ${sent}, but the other channel couldn't be delivered.` }
          : { tone: "info", text: `Invitation resent to ${member.fullName} by ${sent}.` },
      );
    } catch {
      setListError("Couldn't reach the server. Try again.");
    }
  }

  function handleToggleArchive(member: MemberRow) {
    toggleArchiveMutation.mutate(member);
  }

  const saveMemberMutation = useMutation({
    mutationFn: async () => {
      const res = editingMemberId
        ? await fetch(`${TENANT_API_BASE}/team/${editingMemberId}?subdomain=${encodeURIComponent(subdomain)}`, {
            method: "PATCH",
            credentials: "include",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              fullName: formFullName,
              roleId: formRoleId,
              departmentId: formDepartmentId || null,
              customFieldValues: withPhoneValue(formCustomFieldValues, editPhoneVerified ? editOriginalPhone : formPhone),
              ...(!editPhoneVerified && formPhone !== editOriginalPhone ? { phone: formPhone || null } : {}),
            }),
          })
        : await fetch(`${API_BASE}/team?subdomain=${encodeURIComponent(subdomain)}`, {
            method: "POST",
            credentials: "include",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              fullName: formFullName,
              email: formEmail.trim() || undefined,
              roleId: formRoleId,
              departmentId: formDepartmentId || undefined,
              customFieldValues: withPhoneValue(formCustomFieldValues, formPhone),
              phone: formPhone || undefined,
            }),
          });
      if (res.status !== 201 && res.status !== 200) {
        const json = (await res.json().catch(() => null)) as { message?: string } | null;
        throw new Error(json?.message ?? "Couldn't save this team member. Try again.");
      }
      const json = (await res.json().catch(() => null)) as { data?: { inviteSms?: string } } | null;
      return json?.data?.inviteSms ?? "not_applicable";
    },
    onSuccess: (inviteSms) => {
      setFormOpen(false);
      if (inviteSms === "sent") {
        setSaveNotice({ tone: "info", text: "A text message with a link to verify their number and set a password was sent." });
      } else if (inviteSms === "unavailable" || inviteSms === "failed") {
        setSaveNotice({
          tone: "warn",
          text: "Saved, but the text message couldn't be sent. Open the member and choose “Resend text invite” once SMS is working.",
        });
      } else {
        setSaveNotice(null);
      }
      reloadMembers();
    },
    onError: (err: Error) => setFormError(err.message || "Couldn't reach the server. Try again."),
  });

  // Called from `<FormRenderer onSubmit={...}>` — FormRenderer has already run its own
  // client-side required/type validation against every field, including custom ones, before
  // ever calling this.
  function handleFormSubmit() {
    setFormError(null);
    if (!formRoleId) {
      setFormError("Role is required.");
      return;
    }
    if (!editingMemberId && !formEmail.trim() && !formPhone) {
      setFormError("Enter an email address or a phone number.");
      return;
    }
    if (!validateFormCustomFields()) {
      return;
    }
    saveMemberMutation.mutate();
  }

  const descriptionLine = canViewAll
    ? "View and manage everyone in your organization."
    : "View and manage members of your department.";

  return (
    <main className="px-4 py-6 md:px-8 md:py-8">
      <div className="flex items-start justify-between">
        <PageHeader title="Team Members" subtitle={descriptionLine} />
        {canAddMember && (
          <div className="flex items-center gap-2">
            <Button variant="secondary" onClick={() => setBulkImportOpen(true)}>
              Import CSV
            </Button>
            <Button onClick={openCreateForm}>+ Add member</Button>
          </div>
        )}
      </div>

      {listError && <div className="banner-error mt-4">{listError}</div>}

      {saveNotice && (
        <div
          role="status"
          className={`mt-4 flex items-start justify-between gap-3 rounded-md border px-4 py-3 text-sm ${
            saveNotice.tone === "warn" ? "border-amber-200 bg-amber-50 text-amber-800" : "border-border bg-slate-50 text-secondary"
          }`}
        >
          <span>{saveNotice.text}</span>
          <button type="button" className="font-medium underline" onClick={() => setSaveNotice(null)}>
            Dismiss
          </button>
        </div>
      )}

      {importBanner && (
        <div
          className={`mt-4 flex items-center justify-between gap-3 rounded-lg border px-4 py-3 text-sm ${
            importBanner.kind === "completed" && importBanner.failed > 0 ? "border-amber-200 bg-amber-50 text-amber-800" : "border-border bg-slate-50 text-secondary"
          }`}
        >
          <div className="flex items-center gap-2.5">
            {importBanner.kind === "processing" ? (
              <>
                <span className="btn-spinner shrink-0 text-sky-600" aria-hidden="true" />
                <span>
                  Importing {importBanner.total} member{importBanner.total === 1 ? "" : "s"} — {importBanner.processed} of {importBanner.total} done so far…
                </span>
              </>
            ) : (
              <span>
                Import complete: {importBanner.created} created{importBanner.failed > 0 ? `, ${importBanner.failed} failed` : ""}.
                {importBanner.failed > 0 && (
                  <button
                    type="button"
                    onClick={() => downloadBulkImportErrorReport(importBanner.results)}
                    className="ml-2 cursor-pointer font-medium text-cta underline"
                  >
                    Download error report
                  </button>
                )}
              </span>
            )}
          </div>
          <button
            type="button"
            aria-label="Dismiss"
            onClick={() => setImportBanner(null)}
            className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded text-secondary hover:bg-slate-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <div className="mt-6 flex flex-wrap items-center gap-3">
        <Input
          aria-label="Search by name or email"
          placeholder="Search by name or email…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="w-full sm:max-w-xs"
        />
        {canViewAll && (
          <select
            className="field-input w-full sm:max-w-xs"
            aria-label="Filter by department"
            value={departmentFilter}
            onChange={(e) => setDepartmentFilter(e.target.value)}
          >
            <option value="">All departments</option>
            {allDepartments.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>
        )}
        {canManageMembers && (
          <label className="flex items-center gap-2 text-sm text-secondary">
            <input
              type="checkbox"
              checked={includeArchived}
              onChange={(e) => setIncludeArchived(e.target.checked)}
            />
            Include archived
          </label>
        )}
      </div>

      <Card className="mt-4 overflow-hidden p-0">
        {members === null ? (
          <div className="p-8 text-center text-sm text-slate-500">Loading…</div>
        ) : meta?.reason === "no_department_assigned" ? (
          <div className="p-8 text-center text-sm text-slate-500">
            You aren&apos;t assigned to a department yet — ask an admin to assign you one to see your
            team.
          </div>
        ) : members.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-500">
            No members match your search or filter.
          </div>
        ) : (
          <div className="table-scroll">
          <table className="min-w-full divide-y divide-border text-sm">
            <thead className="bg-slate-50">
              <tr>
                <th className="w-10 px-4 py-2" />
                <th className="px-4 py-2 text-left font-medium text-slate-600">Name</th>
                <th className="px-4 py-2 text-left font-medium text-slate-600">Role</th>
                <th className="px-4 py-2 text-left font-medium text-slate-600">Department</th>
                <th className="px-4 py-2 text-left font-medium text-slate-600">Email</th>
                <th className="px-4 py-2 text-left font-medium text-slate-600">Account status</th>
                {canManageMembers && (
                  <th className="px-4 py-2 text-right font-medium text-slate-600">Actions</th>
                )}
              </tr>
            </thead>
            <tbody>
              {members.map((member) => (
                <tr
                  key={member.id}
                  className="cursor-pointer border-t border-border hover:bg-slate-50"
                  onClick={() => router.push(`/users/${member.id}`)}
                >
                  <td className="px-4 py-3" onClick={(e) => e.stopPropagation()}>
                    <input type="checkbox" aria-label={`Select ${member.fullName}`} />
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-3">
                      <MemberAvatar fullName={member.fullName} avatarUrl={member.avatarUrl} />
                      <span className="text-sm text-primary">{member.fullName}</span>
                    </div>
                  </td>
                  <td className="px-4 py-3 text-sm text-secondary">{member.roleName}</td>
                  <td className="px-4 py-3 text-sm text-secondary">{member.departmentName ?? "—"}</td>
                  <td className="px-4 py-3 text-sm text-secondary">{member.email ?? member.phone ?? "—"}</td>
                  <td className="px-4 py-3 text-sm">
                    {member.isArchived ? (
                      <Badge variant="neutral">Archived</Badge>
                    ) : (
                      <Badge variant={member.accountStatus === "active" ? "success" : "warning"}>
                        {member.accountStatus === "active" ? "Active" : "Invited"}
                      </Badge>
                    )}
                  </td>
                  {canManageMembers && (
                    <td className="px-4 py-3 text-right text-sm" onClick={(e) => e.stopPropagation()}>
                      <div className="flex justify-end">
                        <RowActionsMenu
                          onEdit={() => openEditForm(member)}
                          onToggleArchive={() => handleToggleArchive(member)}
                          onResendInvite={
                            member.accountStatus !== "active" && !member.isArchived ? () => handleResendInvite(member) : undefined
                          }
                          isArchived={member.isArchived}
                          isSelf={member.id === currentUserId}
                        />
                      </div>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        )}
      </Card>

      {meta && meta.total > 0 && (
        <Pagination
          className="mt-3"
          page={meta.page}
          pageSize={meta.pageSize}
          total={meta.total}
          onPageChange={setPage}
        />
      )}

      {canAddMember && (
        <BulkImportModal
          open={bulkImportOpen}
          onClose={() => setBulkImportOpen(false)}
          api={{
            start: (rows) => startBulkImport(subdomain, rows),
            poll: (jobId, onUpdate) => pollBulkImportJob(jobId, subdomain, onUpdate),
            smsAvailable: () => fetchInviteSmsAvailable(subdomain),
          }}
          tenantCustomFields={tenantCustomFields.map((f) => ({ fieldKey: f.fieldKey, label: f.label, fieldType: f.fieldType, isRequired: f.isRequired }))}
          onImported={reloadMembers}
        />
      )}

      <Drawer
        open={formOpen}
        onClose={() => setFormOpen(false)}
        side="right"
        title={editingMemberId ? "Edit team member" : "Add team member"}
      >
        {!editingMemberId && (
          <p className="text-sm text-slate-600">
            They&apos;ll get an email with a one-time password, and a text message with a link to verify their number and set a password if you add a phone number.
          </p>
        )}

        {formError && <div className="banner-error mt-4">{formError}</div>}

        {!formHasPhoneField && (
          <div className="mt-4">
            {editingMemberId && editPhoneVerified ? (
              <div>
                <p className="field-label">Phone number</p>
                <p className="text-sm text-slate-700">{editOriginalPhone}</p>
                <p className="field-hint mt-1">Verified. Only the member can change it, from their own profile.</p>
              </div>
            ) : (
              <>
                <PhoneInput id="member-phone" label="Phone number" value={formPhone} onChange={setFormPhone} optional={!!formEmail.trim() || !!editingMemberId} />
                {resendButton}
              </>
            )}
          </div>
        )}

        <div className="mt-4">
          <MemberFieldContext.Provider value={memberFieldContextValue}>
            <FormRenderer
              form={memberEffectiveForm}
              values={memberRendererValues}
              onChange={handleMemberFieldChange}
              onSubmit={handleFormSubmit}
              errors={formCustomFieldErrors}
              isSubmitting={saveMemberMutation.isPending}
              fieldRenderers={MEMBER_FIELD_RENDERERS}
              submitLabel={editingMemberId ? "Save changes" : "Add team member"}
              subdomain={subdomain}
              aiAssist={
                memberEffectiveForm?.aiEnabled
                  ? {
                      generate: (field, mode, context) =>
                        requestFieldAssist(
                          { source: "form-builder", formKey: "member", fieldKey: field.fieldKey, mode, existingValue: (memberRendererValues as Record<string, unknown>)[field.fieldKey] as string | undefined, context },
                          subdomain,
                        ),
                    }
                  : undefined
              }
            />
          </MemberFieldContext.Provider>
        </div>
      </Drawer>
    </main>
  );
}
