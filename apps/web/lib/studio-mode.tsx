"use client";

import { createContext, useContext, useMemo } from "react";
import { setTenantApiBase } from "./tenant-api-client";

/**
 * One course studio, two homes. A tenant authors courses under `/studio/contents` against their own
 * tenant API; a Super Admin authors marketplace courses under `/admin/course-marketplace` against the
 * Platform workspace (`/platform-api/platform-workspace/tenant`), which mounts the very same routes. The
 * studio components are shared; only what they're pointed at differs, and that is all in here:
 * where links go (`paths`), which API `tenantFetch` talks to, and which tenant-only sections to hide.
 */
export const PLATFORM_WORKSPACE_API_BASE = "/platform-api/platform-workspace/tenant";
/** Stands in for the tenant subdomain the shared components thread through every call; the API ignores it. */
export const PLATFORM_WORKSPACE_SUBDOMAIN = "platform-workspace";

export interface StudioPaths {
  list: string;
  create: string;
  createAi: string;
  aiDraft: (draftId: string) => string;
  edit: (courseId: string, tab?: string) => string;
  /** `null` where there is no learner-style preview (the marketplace has no learners of its own). */
  preview: ((courseId: string) => string) | null;
  performance: ((courseId: string) => string) | null;
}

export interface StudioMode {
  mode: "tenant" | "platform";
  paths: StudioPaths;
  /** Course assignment (who in a tenant may take the course) only exists inside a tenant. */
  hasAssignments: boolean;
  /** Authors can be platform operators or free-text names on the marketplace, tenant users in a tenant. */
  authorSource: "tenant-users" | "platform-admins";
}

const tenantPaths: StudioPaths = {
  list: "/studio/contents",
  create: "/studio/contents/create",
  createAi: "/studio/contents/create/ai",
  aiDraft: (id) => `/studio/contents/create/ai/${id}`,
  edit: (id, tab) => `/studio/contents/${id}/edit${tab ? `?tab=${tab}` : ""}`,
  preview: (id) => `/studio/contents/${id}/preview`,
  performance: (id) => `/studio/contents/${id}/performance`,
};

const platformPaths: StudioPaths = {
  list: "/admin/course-marketplace",
  create: "/admin/course-marketplace/create",
  createAi: "/admin/course-marketplace/create/ai",
  aiDraft: (id) => `/admin/course-marketplace/create/ai/${id}`,
  edit: (id, tab) => `/admin/course-marketplace/${id}/edit${tab ? `?tab=${tab}` : ""}`,
  preview: null,
  performance: null,
};

export const TENANT_STUDIO: StudioMode = { mode: "tenant", paths: tenantPaths, hasAssignments: true, authorSource: "tenant-users" };
export const PLATFORM_STUDIO: StudioMode = { mode: "platform", paths: platformPaths, hasAssignments: false, authorSource: "platform-admins" };

const StudioModeContext = createContext<StudioMode>(TENANT_STUDIO);

/** Tenant is the default, so every existing tenant page works without a provider. */
export function useStudioMode(): StudioMode {
  return useContext(StudioModeContext);
}

export function PlatformStudioProvider({ children }: { children: React.ReactNode }) {
  // Set during render, on every render, so it is already in place before any child's effect fires its first
  // request. Deliberately NOT reset on unmount: a child's effect runs before this component's, so in React's
  // strict-mode remount a cleanup here would flip the base back to the tenant API just before the children's
  // effects re-run. Only a Super Admin ever reaches this provider, and none of their pages use the tenant API.
  setTenantApiBase(PLATFORM_WORKSPACE_API_BASE);
  const value = useMemo(() => PLATFORM_STUDIO, []);
  return <StudioModeContext.Provider value={value}>{children}</StudioModeContext.Provider>;
}
