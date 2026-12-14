"use client";

import PhoneInput from "@/app/_shared/sign-in/phone-input";
import { useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { useQuery, useQueryClient, keepPreviousData } from "@tanstack/react-query";
import SignInPhoneCard from "./sign-in-phone-card";
import { parsePhoneNumberFromString } from "libphonenumber-js";
import { ArrowLeft, Mail, Phone, MapPin, Link2, AtSign, Camera, ChevronDown, LogOut, Shield, Building2, Pencil, ImagePlus, Info } from "lucide-react";
import {
  Card,
  Badge,
  Button,
  Input,
  Modal,
  Popover,
  PopoverMenuItem,
  ActivityChart,
  ACTIVITY_PARTICIPATION_COLOR,
  ACTIVITY_QUIZ_COLOR,
  formatDurationShort,
  PerformanceGauge,
  TrendLineChart,
} from "@tm/ui";
import { useEffectiveForm } from "@tm/form-builder";
import { NotificationBell } from "@/app/_shared/notifications/notification-bell";
import { uploadFileToPresignedUrl } from "@/lib/tenant-api-client";

const TENANT_API_BASE = "/tenant-api/tenant";
const TENANT_AUTH_API_BASE = "/tenant-api/tenant-auth";

interface UserProfileClientProps {
  subdomain: string;
  userId: string;
  viewerId: string;
  isSelf: boolean;
  canEdit: boolean;
}

interface ProfileData {
  id: string;
  fullName: string;
  email: string;
  avatarUrl: string | null;
  phone?: string | null;
  phoneVerified?: boolean;
  roleName: string;
  departmentName: string | null;
  accountStatus: "invited" | "active";
  isArchived: boolean;
  invitedAt: string;
}

type Period = "week" | "month" | "year";
const PERIOD_LABEL: Record<Period, string> = { week: "This Week", month: "This Month", year: "This Year" };

interface ActivityPoint {
  label: string;
  participationSeconds: number;
  quizSeconds: number;
}

interface TrendPoint {
  label: string;
  scorePercent: number | null;
}

interface TopCourse {
  courseId: string;
  title: string;
  seconds: number;
}

interface CategoryStrength {
  categoryId: string;
  categoryName: string;
  averageScorePercent: number;
}

interface LearningSummary {
  totalSeconds: number;
  activity: ActivityPoint[];
  topCourses: TopCourse[];
  performance: { totalScorePercent: number | null; categoryStrength: CategoryStrength[] };
  trend: TrendPoint[];
}

function formatHoursMinutes(totalSeconds: number): { hours: number; minutes: number } {
  const totalMinutes = Math.round(totalSeconds / 60);
  return { hours: Math.floor(totalMinutes / 60), minutes: totalMinutes % 60 };
}

const TOP_COURSE_TINTS = ["bg-blue-50", "bg-amber-50", "bg-slate-100"];

// Second-person ("dive into a course...") reads fine coaching yourself, but odd coming from an
// admin looking at someone else's still-empty profile — so the "no data yet" tier is self-only;
// an admin viewing another user with no score data just sees no banner at all.
function getMotivationalMessage(totalScorePercent: number | null, isSelf: boolean): string | null {
  if (totalScorePercent === null) return isSelf ? "Every journey starts with a first step — dive into a course to get your performance stats rolling!" : null;
  if (totalScorePercent >= 75) return "Excellent work! You're performing at a high level — keep up the momentum. 🎉";
  if (totalScorePercent >= 40) return "Solid progress. Success is the sum of small efforts, repeated day after day — keep going!";
  return "You're just getting started. Consistency beats intensity — a little each day adds up. 💪";
}

interface EnrolledCourse {
  id: string;
  title: string;
  categoryName: string | null;
  courseImageUrl: string | null;
  progressPercent: number;
  status: "completed" | "in_progress" | "not_started";
  scorePercent: number | null;
  certificateUrl: string | null;
}

const STATUS_LABEL: Record<string, string> = { completed: "Completed", in_progress: "Ongoing", not_started: "Not started" };
const STATUS_VARIANT: Record<string, "success" | "warning" | "neutral"> = {
  completed: "success",
  in_progress: "warning",
  not_started: "neutral",
};

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { credentials: "include" });
  return res.json() as Promise<T>;
}

export default function UserProfileClient({ subdomain, userId, viewerId, isSelf, canEdit }: UserProfileClientProps) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [courseSearch, setCourseSearch] = useState("");
  const [period, setPeriod] = useState<Period>("week");

  const [editOpen, setEditOpen] = useState(false);
  const [editPhone, setEditPhone] = useState("");
  const [editAddress, setEditAddress] = useState("");
  const [editLinkedin, setEditLinkedin] = useState("");
  const [editAvatarFile, setEditAvatarFile] = useState<File | null>(null);
  const [editAvatarPreview, setEditAvatarPreview] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // Same request/redirect pattern as AppShell's own "Log out" (app-shell.tsx) — this page renders
  // outside AppShell entirely (no dashboard chrome), so it needs its own copy rather than reusing
  // that component's internal handler.
  async function handleLogout() {
    await fetch(`${TENANT_AUTH_API_BASE}/logout?subdomain=${encodeURIComponent(subdomain)}`, {
      method: "POST",
      credentials: "include",
    });
    router.push("/tenant");
  }

  const profileQuery = useQuery({
    queryKey: ["user-profile", userId, subdomain],
    queryFn: () => fetchJson<{ success: boolean; data?: ProfileData }>(`${TENANT_API_BASE}/team/${userId}?subdomain=${encodeURIComponent(subdomain)}`),
  });

  const customFieldValuesQuery = useQuery({
    queryKey: ["member-custom-field-values", userId, subdomain],
    queryFn: () =>
      fetchJson<{ data: Record<string, unknown> }>(
        `${TENANT_API_BASE}/custom-field-values?formKey=member&entityId=${userId}&subdomain=${encodeURIComponent(subdomain)}`,
      ),
  });

  // Same "member" form definitions team-settings-client.tsx uses — labels for the Contact/Social
  // custom fields this page reads by fieldKey, rather than hardcoding tenant-editable copy.
  const { form: memberForm } = useEffectiveForm("member", subdomain);
  const tenantCustomFields = (memberForm?.steps.flatMap((s) => s.sections.flatMap((sec) => sec.fields)) ?? []).filter((f) => !f.isSystem);

  const learningSummaryQuery = useQuery({
    queryKey: ["user-learning-summary", userId, subdomain, period],
    queryFn: () =>
      fetchJson<{ data: LearningSummary }>(
        `${TENANT_API_BASE}/users/${userId}/learning-summary?period=${period}&subdomain=${encodeURIComponent(subdomain)}`,
      ),
    // Switching the period dropdown changes this query's key, which would otherwise blank the
    // whole Learning Activity card back to <ChartSkeleton/> while the new range loads — this keeps
    // the previous period's numbers on screen until the new ones arrive, so only the numbers
    // themselves update in place rather than the section flashing/reloading. The Contact and
    // Enrolled Courses cards are unaffected either way — they're separate queries with their own
    // keys that don't include `period`.
    placeholderData: keepPreviousData,
  });

  const enrolledCoursesQuery = useQuery({
    queryKey: ["user-enrolled-courses", userId, subdomain],
    queryFn: () => fetchJson<{ data: EnrolledCourse[] }>(`${TENANT_API_BASE}/users/${userId}/enrolled-courses?subdomain=${encodeURIComponent(subdomain)}`),
  });

  const profile = profileQuery.data?.data;
  const values = customFieldValuesQuery.data?.data ?? {};
  const summary = learningSummaryQuery.data?.data;
  const courses = enrolledCoursesQuery.data?.data ?? [];
  const filteredCourses = courses.filter((c) => c.title.toLowerCase().includes(courseSearch.toLowerCase()));

  function fieldValue(fieldKey: string): string {
    const v = values[fieldKey];
    if (v == null || v === "") return "";
    return Array.isArray(v) ? v.join(", ") : String(v);
  }
  function fieldLabel(fieldKey: string, fallback: string): string {
    return tenantCustomFields.find((f) => f.fieldKey === fieldKey)?.label ?? fallback;
  }

  if (profileQuery.isLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50">
        <p className="text-body-sm">Loading…</p>
      </div>
    );
  }

  if (!profile) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 bg-slate-50">
        <p className="text-body-sm">This profile isn&apos;t available.</p>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => router.push("/dashboard")}>
          Back to Dashboard
        </button>
      </div>
    );
  }

  const phone = fieldValue("phone_number");
  const address = fieldValue("address");
  const linkedin = fieldValue("linkedin");
  const twitter = fieldValue("twitter");
  const instagram = fieldValue("instagram");
  const motivationalMessage = summary ? getMotivationalMessage(summary.performance.totalScorePercent, isSelf) : null;

  function openEditModal() {
    setEditPhone(phone);
    setEditAddress(address);
    setEditLinkedin(linkedin);
    setEditAvatarFile(null);
    setEditAvatarPreview(null);
    setSaveError(null);
    setEditOpen(true);
  }

  function handleAvatarFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setEditAvatarFile(file);
    setEditAvatarPreview(URL.createObjectURL(file));
  }

  async function handleSaveProfile() {
    setSaving(true);
    setSaveError(null);
    try {
      if (editAvatarFile) {
        const uploadRes = await fetch(`${TENANT_API_BASE}/users/${userId}/avatar?subdomain=${encodeURIComponent(subdomain)}`, {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ fileName: editAvatarFile.name, contentType: editAvatarFile.type, sizeBytes: editAvatarFile.size }),
        });
        const uploadJson = await uploadRes.json();
        if (!uploadRes.ok) throw new Error(uploadJson.message || "Failed to start the picture upload.");
        await uploadFileToPresignedUrl(uploadJson.data.uploadUrl, editAvatarFile, editAvatarFile.type);
        const confirmRes = await fetch(`${TENANT_API_BASE}/attachments/${uploadJson.data.id}/confirm?subdomain=${encodeURIComponent(subdomain)}`, {
          method: "POST",
          credentials: "include",
        });
        if (!confirmRes.ok) throw new Error("The picture uploaded, but couldn't be confirmed.");
      }

      // The dedicated self-service endpoint, not the generic `PUT /tenant/custom-field-values` —
      // that one validates every non-system field on the form, so a tenant with an older,
      // never-backfilled required field (e.g. "Employee ID") would block this save on a field the
      // user never touched. This endpoint only validates/writes the fields actually submitted.
      const valuesRes = await fetch(`${TENANT_API_BASE}/users/${userId}/profile-fields?subdomain=${encodeURIComponent(subdomain)}`, {
        method: "PUT",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone_number: editPhone, address: editAddress, linkedin: editLinkedin }),
      });
      if (!valuesRes.ok) {
        const json = await valuesRes.json().catch(() => ({}) as { message?: string });
        throw new Error(json.message || "Failed to save your details.");
      }

      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["user-profile", userId, subdomain] }),
        queryClient.invalidateQueries({ queryKey: ["member-custom-field-values", userId, subdomain] }),
      ]);
      setEditOpen(false);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : "Something went wrong.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex min-h-screen flex-col bg-slate-50">
      <header className="sticky top-0 z-20 flex items-center justify-between gap-3 border-b border-border bg-white px-8 py-4">
        <div className="flex items-center gap-3">
          <button
            type="button"
            aria-label="Back"
            className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-secondary hover:bg-slate-50 hover:text-primary"
            onClick={() => router.back()}
          >
            <ArrowLeft className="h-5 w-5" />
          </button>
          <h1 className="shell-page-header-title text-xl">{isSelf ? "My Profile" : "Team Member Profile"}</h1>
        </div>
        <div className="flex items-center gap-2">
          <NotificationBell subdomain={subdomain} userId={viewerId} />
          <button
            type="button"
            onClick={handleLogout}
            className="flex h-9 items-center gap-2 rounded-lg px-3 text-body-sm text-secondary hover:bg-slate-50 hover:text-primary"
          >
            <LogOut className="h-4 w-4" />
            Log out
          </button>
        </div>
      </header>

      <div className="mx-auto grid w-full max-w-[1500px] grid-cols-1 gap-6 p-6 lg:grid-cols-[320px_1fr_420px]">
        <Card className="flex flex-col gap-5 p-6 lg:row-span-2">
          <div className="flex flex-col items-center gap-3 px-2">
            {profile.avatarUrl ? (
              // eslint-disable-next-line @next/next/no-img-element -- presigned R2 URL, no next/image domain config for it
              <img
                src={profile.avatarUrl}
                alt=""
                className="h-24 w-24 rounded-full border-4 border-white object-cover shadow-card-md"
              />
            ) : (
              <div className="flex h-24 w-24 items-center justify-center rounded-full border-4 border-white bg-primary text-2xl font-semibold text-white shadow-card-md">
                {profile.fullName.charAt(0).toUpperCase()}
              </div>
            )}
            <div className="flex items-center gap-2">
              <Badge variant={profile.isArchived ? "danger" : profile.accountStatus === "invited" ? "warning" : "success"}>
                {profile.isArchived ? "Archived" : profile.accountStatus === "invited" ? "Invited" : "Active"}
              </Badge>
            </div>
            <h2 className="text-h2 text-center">{profile.fullName}</h2>
            <p className="text-body-sm">
              Joined {new Date(profile.invitedAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}
            </p>
            <div className="flex w-full gap-2">
              <a
                href={`mailto:${profile.email}`}
                className="flex h-10 w-10 items-center justify-center rounded-lg border border-border text-secondary hover:bg-slate-50"
                aria-label="Email"
              >
                <Mail className="h-4 w-4" />
              </a>
              {phone && (
                <a
                  href={`tel:${phone}`}
                  className="flex h-10 w-10 items-center justify-center rounded-lg border border-border text-secondary hover:bg-slate-50"
                  aria-label="Call"
                >
                  <Phone className="h-4 w-4" />
                </a>
              )}
              {canEdit && !isSelf && (
                <Link href="/settings/team" className="btn btn-secondary btn-sm flex-1 justify-center">
                  Manage in Team
                </Link>
              )}
              {isSelf && (
                <button type="button" onClick={openEditModal} className="btn btn-secondary btn-sm flex-1 justify-center">
                  <Pencil className="h-4 w-4" />
                  Edit
                </button>
              )}
            </div>
          </div>

          <div>
            <h3 className="text-h3 mb-3">Contact</h3>
            <div className="flex flex-col gap-3">
              <ContactRow icon={<Mail className="h-4 w-4" />} label="Email" value={profile.email} />
              {phone && <ContactRow icon={<Phone className="h-4 w-4" />} label={fieldLabel("phone_number", "Phone Number")} value={phone} />}
              {isSelf ? (
                <SignInPhoneCard
                  subdomain={subdomain}
                  phone={profile.phone ?? null}
                  verified={profile.phoneVerified ?? false}
                  suggestedPhone={(() => {
                    const parsed = phone ? parsePhoneNumberFromString(phone) : undefined;
                    return parsed?.isValid() ? parsed.number : null;
                  })()}
                  onChanged={() => queryClient.invalidateQueries({ queryKey: ["user-profile", userId, subdomain] })}
                />
              ) : (
                profile.phone && (
                  <ContactRow
                    icon={<Phone className="h-4 w-4" />}
                    label="Sign-in phone number"
                    value={`${profile.phone} (${profile.phoneVerified ? "verified" : "not verified"})`}
                  />
                )
              )}
              {address && <ContactRow icon={<MapPin className="h-4 w-4" />} label={fieldLabel("address", "Address")} value={address} />}
            </div>
          </div>

          <div>
            <h3 className="text-h3 mb-3">Work Info</h3>
            <div className="flex flex-col gap-3">
              <ContactRow icon={<Shield className="h-4 w-4" />} label="Role" value={profile.roleName} />
              <ContactRow icon={<Building2 className="h-4 w-4" />} label="Department" value={profile.departmentName ?? "No department assigned"} />
            </div>
          </div>

          {(linkedin || twitter || instagram) && (
            <div>
              <h3 className="text-h3 mb-3">Social Media</h3>
              <div className="flex flex-col gap-3">
                {linkedin && <ContactRow icon={<Link2 className="h-4 w-4" />} label="LinkedIn" value={linkedin} />}
                {twitter && <ContactRow icon={<AtSign className="h-4 w-4" />} label="Twitter" value={twitter} />}
                {instagram && <ContactRow icon={<Camera className="h-4 w-4" />} label="Instagram" value={instagram} />}
              </div>
            </div>
          )}
        </Card>

        <Card className="p-6">
          <div className="mb-4 flex items-center justify-between">
            <h3 className="text-h3">Learning Activity</h3>
            <Popover
              width={160}
              trigger={
                <span className="flex items-center gap-1 rounded-lg border border-border px-3 py-1.5 text-body-sm text-primary hover:bg-slate-50">
                  {PERIOD_LABEL[period]}
                  <ChevronDown className="h-3.5 w-3.5" />
                </span>
              }
            >
              {(close) => (
                <>
                  {(Object.keys(PERIOD_LABEL) as Period[]).map((key) => (
                    <PopoverMenuItem
                      key={key}
                      icon={<span className={`h-1.5 w-1.5 rounded-full ${period === key ? "bg-cta" : "bg-transparent"}`} />}
                      title={PERIOD_LABEL[key]}
                      onClick={() => {
                        setPeriod(key);
                        close();
                      }}
                    />
                  ))}
                </>
              )}
            </Popover>
          </div>

          {summary ? (
            <>
              {(() => {
                const { hours, minutes } = formatHoursMinutes(summary.totalSeconds);
                return (
                  <p className="mb-1">
                    <span className="text-display">{hours}</span> <span className="text-body-sm">hours</span>{" "}
                    <span className="text-display">{minutes}</span> <span className="text-body-sm">minutes</span>
                  </p>
                );
              })()}
              <div className="mb-2 flex items-center gap-4">
                <span className="flex items-center gap-1.5 text-caption">
                  <span className="h-2 w-2 rounded-full" style={{ backgroundColor: ACTIVITY_PARTICIPATION_COLOR }} />
                  Participation
                </span>
                <span className="flex items-center gap-1.5 text-caption">
                  <span className="h-2 w-2 rounded-full" style={{ backgroundColor: ACTIVITY_QUIZ_COLOR }} />
                  Assessment
                </span>
              </div>
              <ActivityChart data={summary.activity} />

              {summary.topCourses.length > 0 && (
                <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
                  {summary.topCourses.map((course, i) => (
                    <div key={course.courseId} className={`rounded-lg p-3 ${TOP_COURSE_TINTS[i % TOP_COURSE_TINTS.length]}`}>
                      <p className="text-h3">{formatDurationShort(course.seconds)}</p>
                      <p className="text-caption mt-1 truncate" title={course.title}>
                        {course.title}
                      </p>
                    </div>
                  ))}
                </div>
              )}
            </>
          ) : (
            <ChartSkeleton />
          )}
        </Card>

        <Card className="flex flex-col gap-6 p-6">
          <div>
            <div className="mb-4 flex items-center gap-1.5">
              <h3 className="text-h3">Performance</h3>
              <div className="group relative flex">
                <Info className="h-4 w-4 cursor-help text-muted" />
                <div className="pointer-events-none absolute left-1/2 top-full z-10 mt-2 w-72 -translate-x-1/2 rounded-lg border border-border bg-white p-3 text-body-sm text-primary opacity-0 shadow-card-md transition-opacity group-hover:opacity-100">
                  <p className="mb-2">
                    <span className="font-semibold">Total Score</span> is the average across every assessment this user has taken, across all categories
                    — including any not broken out below.
                  </p>
                  <p>
                    Each category percentage (e.g. Leadership) is that category&apos;s own average only. They won&apos;t necessarily average into the
                    Total Score, since Total Score can include categories not shown here.
                  </p>
                </div>
              </div>
            </div>
            {summary ? (
              <PerformanceGauge
                categories={summary.performance.categoryStrength}
                totalScorePercent={summary.performance.totalScorePercent}
              />
            ) : (
              <ChartSkeleton />
            )}
          </div>
          <div>
            <h4 className="text-caption mb-2">Assessment Score Trend (6 months)</h4>
            {summary ? <TrendLineChart data={summary.trend} /> : <ChartSkeleton />}
          </div>
          {motivationalMessage && (
            <div className="rounded-lg bg-amber-50 p-4">
              <p className="text-body-sm text-primary">{motivationalMessage}</p>
            </div>
          )}
        </Card>

        <Card className="col-span-1 flex flex-col gap-4 p-6 lg:col-start-2 lg:col-span-2">
          <div className="flex items-center justify-between gap-3">
            <h3 className="text-h3 shrink-0 whitespace-nowrap">Enrolled Courses</h3>
            <input
              className="field-input h-9 w-full max-w-[220px] text-sm"
              placeholder="Search course, category, etc"
              value={courseSearch}
              onChange={(e) => setCourseSearch(e.target.value)}
            />
          </div>
          {enrolledCoursesQuery.isLoading ? (
            <p className="text-body-sm">Loading…</p>
          ) : filteredCourses.length === 0 ? (
            <p className="text-body-sm">No enrolled courses.</p>
          ) : (
            <div className="flex flex-col gap-3">
              {filteredCourses.map((course) => (
                <EnrolledCourseRow key={course.id} course={course} />
              ))}
            </div>
          )}
        </Card>
      </div>

      <Modal open={editOpen} onClose={() => setEditOpen(false)} title="Edit Profile">
        <div className="flex flex-col gap-4">
          <div className="flex flex-col items-center gap-2">
            <div className="relative">
              {editAvatarPreview || profile.avatarUrl ? (
                // eslint-disable-next-line @next/next/no-img-element -- local object URL or presigned R2 URL, neither works with next/image
                <img src={editAvatarPreview ?? profile.avatarUrl ?? undefined} alt="" className="h-20 w-20 rounded-full object-cover" />
              ) : (
                <div className="flex h-20 w-20 items-center justify-center rounded-full bg-primary text-xl font-semibold text-white">
                  {profile.fullName.charAt(0).toUpperCase()}
                </div>
              )}
              <label className="absolute -bottom-1 -right-1 flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border border-border bg-white text-secondary hover:text-primary">
                <ImagePlus className="h-3.5 w-3.5" />
                <input type="file" accept="image/jpeg,image/png,image/gif,image/webp" className="hidden" onChange={handleAvatarFileChange} />
              </label>
            </div>
            <p className="text-caption">Click the icon to change your picture</p>
          </div>

          <PhoneInput id="profile-phone" label="Phone Number" optional value={editPhone} onChange={setEditPhone} emitRaw />
          <Input label="Address" value={editAddress} onChange={(e) => setEditAddress(e.target.value)} placeholder="Address" />
          <Input label="LinkedIn" value={editLinkedin} onChange={(e) => setEditLinkedin(e.target.value)} placeholder="LinkedIn handle or URL" />

          {saveError && <p className="text-body-sm text-danger">{saveError}</p>}

          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setEditOpen(false)} disabled={saving}>
              Cancel
            </Button>
            <Button onClick={handleSaveProfile} isLoading={saving}>
              Save changes
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

function ContactRow({ icon, label, value }: { icon: ReactNode; label: string; value: string }) {
  return (
    <div className="flex items-start gap-3">
      <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-secondary">{icon}</span>
      <div className="min-w-0 flex-1">
        <p className="text-caption">{label}</p>
        <p className="text-body-sm text-primary break-words">{value}</p>
      </div>
    </div>
  );
}

function ChartSkeleton() {
  return <div className="flex h-[220px] items-center justify-center text-body-sm">Loading…</div>;
}

// Fallback for a course with no uploaded/AI-selected image — a stable per-course color (from its
// title) rather than the same flat gray for every row or a fabricated placeholder image.
const COURSE_THUMBNAIL_COLORS = ["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4", "#4a3aa7"];
function thumbnailColorFor(title: string): string {
  let hash = 0;
  for (let i = 0; i < title.length; i++) hash = (hash * 31 + title.charCodeAt(i)) >>> 0;
  return COURSE_THUMBNAIL_COLORS[hash % COURSE_THUMBNAIL_COLORS.length];
}

function EnrolledCourseRow({ course }: { course: EnrolledCourse }) {
  return (
    <div className="flex flex-wrap items-center gap-4 rounded-lg border border-border p-4">
      {course.courseImageUrl ? (
        // eslint-disable-next-line @next/next/no-img-element -- presigned R2 URL, no next/image domain config for it
        <img src={course.courseImageUrl} alt="" className="h-12 w-12 shrink-0 rounded-lg object-cover" />
      ) : (
        <div className="h-12 w-12 shrink-0 rounded-lg" style={{ backgroundColor: thumbnailColorFor(course.title) }} />
      )}
      <div className="min-w-[160px] flex-1">
        <p className="text-body truncate font-semibold text-primary">{course.title}</p>
        <p className="text-caption">{course.categoryName ?? "Uncategorized"}</p>
      </div>
      <div className="w-20">
        <div className="h-2 w-full rounded-full bg-slate-100">
          <div
            className="h-full rounded-full bg-cta"
            style={{ width: `${Math.min(100, Math.max(0, course.progressPercent))}%` }}
          />
        </div>
        <p className="text-caption mt-1">{Math.round(course.progressPercent)}%</p>
      </div>
      <Badge variant={STATUS_VARIANT[course.status] ?? "neutral"}>{STATUS_LABEL[course.status] ?? course.status}</Badge>
      <div className="text-body-sm w-16">{course.scorePercent !== null ? `${Math.round(course.scorePercent)}/100` : "—"}</div>
      <div className="w-20">
        <p className="text-caption">Certificate</p>
        <p className="text-body-sm text-primary">{course.certificateUrl ? "Available" : "None"}</p>
      </div>
    </div>
  );
}
