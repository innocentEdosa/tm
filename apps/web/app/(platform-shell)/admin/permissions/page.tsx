"use client";

// Restyled to the locked design system (Role-Based Dashboard Shell spec's design-system/tm/MASTER.md)
// as part of the Super Admin Platform Dashboard Shell spec — presentation only; all fetch/state
// logic is unchanged from before this feature (research.md §6, FR-004). Kept as a Client Component
// (unlike the shell's Home page) since this page makes its own ongoing data fetches after the
// shell's layout has already confirmed a session — the unauthenticated/redirect handling here covers
// a session expiring *while already on this page*, not the initial load the layout already guards.
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import type { ApiResponse } from "@tm/types";
import { Search } from "lucide-react";
import { Badge, Card, PageHeader, Pagination } from "@tm/ui";

interface Permission {
  id: string;
  key: string;
  displayName: string;
  description: string;
  category: string;
}

interface RoleTemplate {
  id: string;
  key: string;
  name: string;
  description: string;
  isPlatformOnly: boolean;
  permissions: string[];
}

const API_BASE = "/platform-api";
const PAGE_SIZE = 10;

class UnauthenticatedError extends Error {}

async function fetchJson<T>(path: string): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, { credentials: "include", cache: "no-store" });
  if (res.status === 401) throw new UnauthenticatedError();
  if (!res.ok) throw new Error("load-failed");
  const json = (await res.json()) as ApiResponse<T>;
  return json.data;
}

export default function AdminPermissionsPage() {
  const router = useRouter();
  // The catalog is a small, fixed list returned whole, so search, filter and paging happen here in the browser.
  const [search, setSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [page, setPage] = useState(1);
  const permissionsQuery = useQuery({
    queryKey: ["admin-permissions"],
    queryFn: () => fetchJson<Permission[]>("/admin/permissions"),
    retry: false,
  });
  const roleTemplatesQuery = useQuery({
    queryKey: ["admin-role-templates"],
    queryFn: () => fetchJson<RoleTemplate[]>("/admin/role-templates"),
    retry: false,
  });

  const isUnauthenticated =
    permissionsQuery.error instanceof UnauthenticatedError || roleTemplatesQuery.error instanceof UnauthenticatedError;
  const isError = (permissionsQuery.isError || roleTemplatesQuery.isError) && !isUnauthenticated;
  const isLoading = permissionsQuery.isPending || roleTemplatesQuery.isPending;

  useEffect(() => {
    if (isUnauthenticated) {
      router.replace("/platform/login");
    }
  }, [isUnauthenticated, router]);

  const allPermissions = permissionsQuery.data ?? [];
  const categories = Array.from(new Set(allPermissions.map((p) => p.category))).sort();
  const needle = search.trim().toLowerCase();
  const filtered = allPermissions.filter(
    (p) =>
      (!categoryFilter || p.category === categoryFilter) &&
      (!needle || [p.key, p.displayName, p.description].some((v) => v.toLowerCase().includes(needle))),
  );
  const paged = filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  return (
    <div>
      <PageHeader
        title="Permissions & Role Templates"
        subtitle="Platform-wide permission catalog and default role templates. Read-only."
      />

      {(isLoading || isUnauthenticated) && (
        <p className="mt-8 text-sm text-slate-600">Loading…</p>
      )}

      {isError && (
        <div role="alert" className="banner-error mt-8">
          Couldn&apos;t load permissions or role templates. Try again later.
        </div>
      )}

      {!isLoading && !isUnauthenticated && !isError && permissionsQuery.data && roleTemplatesQuery.data && (
        <>
          <section className="mt-10">
            <h2 className="text-xl font-semibold text-primary">Permission Catalog</h2>
            {permissionsQuery.data.length > 0 ? (
              <>
                <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
                  <div className="relative max-w-xs flex-1">
                    <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400" />
                    <input
                      type="search"
                      className="field-input !pl-9"
                      placeholder="Search permissions…"
                      aria-label="Search permissions by key, name, or description"
                      value={search}
                      onChange={(e) => {
                        setSearch(e.target.value);
                        setPage(1);
                      }}
                    />
                  </div>
                  <select
                    className="field-input max-w-xs"
                    aria-label="Filter by category"
                    value={categoryFilter}
                    onChange={(e) => {
                      setCategoryFilter(e.target.value);
                      setPage(1);
                    }}
                  >
                    <option value="">All Categories</option>
                    {categories.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>

                <Card className="mt-4 overflow-hidden p-0">
                  {filtered.length === 0 ? (
                    <div className="p-8 text-center text-sm text-slate-500">No permissions match this filter.</div>
                  ) : (
                    <div className="table-scroll">
                      <table className="w-full min-w-[720px] table-fixed divide-y divide-border text-sm">
                        <colgroup>
                          <col className="w-[24%]" />
                          <col className="w-[22%]" />
                          <col className="w-[34%]" />
                          <col className="w-[20%]" />
                        </colgroup>
                        <thead className="bg-slate-50">
                          <tr>
                            <th scope="col" className="px-4 py-2 text-left font-medium text-slate-600">
                              Key
                            </th>
                            <th scope="col" className="px-4 py-2 text-left font-medium text-slate-600">
                              Display Name
                            </th>
                            <th scope="col" className="px-4 py-2 text-left font-medium text-slate-600">
                              Description
                            </th>
                            <th scope="col" className="px-4 py-2 text-left font-medium text-slate-600">
                              Category
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {paged.map((permission) => (
                            <tr key={permission.id} className="border-t border-border hover:bg-slate-50">
                              <td className="truncate px-4 py-3 font-mono text-xs text-primary" title={permission.key}>
                                {permission.key}
                              </td>
                              <td className="truncate px-4 py-3 text-sm font-medium text-primary">{permission.displayName}</td>
                              <td className="px-4 py-3 text-sm text-secondary">{permission.description}</td>
                              <td className="px-4 py-3 text-sm">
                                <Badge variant="accent">{permission.category}</Badge>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </Card>

                {filtered.length > 0 && (
                  <Pagination className="mt-3" page={page} pageSize={PAGE_SIZE} total={filtered.length} onPageChange={setPage} />
                )}
              </>
            ) : (
              <p className="mt-4 text-sm text-slate-600">No permissions found.</p>
            )}
          </section>

          <section className="mt-12">
            <h2 className="text-xl font-semibold text-primary">Role Templates</h2>
            {roleTemplatesQuery.data.length > 0 ? (
              <div className="mt-4 grid gap-4 sm:grid-cols-2">
                {roleTemplatesQuery.data.map((template) => (
                  <div key={template.id} className="rounded-lg border border-border p-4">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="font-semibold text-primary">{template.name}</h3>
                      {template.isPlatformOnly && <Badge variant="neutral">Platform only</Badge>}
                    </div>
                    <p className="mt-1 text-sm text-slate-600">{template.description}</p>
                    <div className="mt-3 flex flex-wrap gap-1.5">
                      {template.permissions.length > 0 ? (
                        template.permissions.map((key) => (
                          <Badge key={key} variant="accent" className="font-mono">
                            {key}
                          </Badge>
                        ))
                      ) : (
                        <span className="text-xs text-slate-500">No permissions</span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <p className="mt-4 text-sm text-slate-600">No role templates found.</p>
            )}
          </section>
        </>
      )}
    </div>
  );
}
