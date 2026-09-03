import {
  TrendingUp,
  Settings,
  Monitor,
  Users,
  Target,
  ClipboardList,
  AlertTriangle,
  BookOpen,
  Briefcase,
  GraduationCap,
  Layers,
  Zap,
  Shield,
  Flag,
  Star,
  CheckCircle,
  Clock,
  MapPin,
  MessageSquare,
  FileText,
  Search,
  Mail,
  Phone,
  Link2,
  Lock,
  Eye,
  Hash,
  DollarSign,
  Percent,
  Calendar,
  User,
  Building2,
  Globe,
  type LucideIcon,
} from "lucide-react";
import type { FieldType, FormField } from "./types/field";

/** A small, curated icon set a Super Admin can attach to a form section (or, via a field's own
 * `validation.optionIcons` map, to an individual select/multiselect/radio option) — purely
 * presentational, resolved client-side from a stored name (never a component reference, which
 * can't cross the server/client boundary or survive a JSON round-trip through the API). Mirrors
 * `@tm/ui`'s own `ICONS` registry pattern (`app-shell.tsx`) for nav icons — kept as this
 * package's own registry rather than importing that one, since the icon *set* relevant to form
 * content (growth, gaps, people, priority, …) is a different vocabulary than app navigation. */
export const FORM_ICONS = {
  trendingUp: TrendingUp,
  settings: Settings,
  monitor: Monitor,
  users: Users,
  target: Target,
  clipboardList: ClipboardList,
  alertTriangle: AlertTriangle,
  bookOpen: BookOpen,
  briefcase: Briefcase,
  graduationCap: GraduationCap,
  layers: Layers,
  zap: Zap,
  shield: Shield,
  flag: Flag,
  star: Star,
  checkCircle: CheckCircle,
  clock: Clock,
  mapPin: MapPin,
  messageSquare: MessageSquare,
  fileText: FileText,
  // Added for prefix/suffix input icons (`validation.icons`) — general-purpose enough that a
  // section or an option might reasonably use them too, so folded into this one shared registry
  // rather than starting a second, icon-slot-only set.
  search: Search,
  mail: Mail,
  phone: Phone,
  link: Link2,
  lock: Lock,
  eye: Eye,
  hash: Hash,
  dollarSign: DollarSign,
  percent: Percent,
  calendar: Calendar,
  user: User,
  building: Building2,
  globe: Globe,
} satisfies Record<string, LucideIcon>;

export type FormIconName = keyof typeof FORM_ICONS;

export function isFormIconName(value: string): value is FormIconName {
  return value in FORM_ICONS;
}

/** Resolves a stored icon name to its component, or `null` for an unset/unrecognized name (e.g.
 * a name from a future registry version this build predates) — callers render nothing rather
 * than throwing, matching this field's fully-optional, purely-presentational role. */
export function resolveFormIcon(name: string | null | undefined): LucideIcon | null {
  if (!name || !isFormIconName(name)) return null;
  return FORM_ICONS[name];
}

/** `FieldType`s a prefix/suffix icon (`validation.icons`) applies to — every single-line-ish
 * text-entry type. Deliberately excludes `date`/`datetime` (the native picker already renders its
 * own leading/trailing icon there, so a configured one would visually collide) and every
 * choice/reference/file type (nothing shaped like "text with an icon at either edge" to decorate).
 * The one place this set is defined — a builder UI checks it to decide whether to show the icon
 * pickers at all, and it doubles as this feature's own "which types are these applicable to"
 * documentation. */
export const ICON_SLOT_FIELD_TYPES: readonly FieldType[] = ["text", "textarea", "number", "email", "url"];

export function supportsIconSlots(fieldType: FieldType | string): boolean {
  return (ICON_SLOT_FIELD_TYPES as readonly string[]).includes(fieldType);
}

/** Resolves one slot (`prefix` or `suffix`) of a field's own `validation.icons` to its icon
 * component — the one place every icon-slot-supporting field component reads this config, so
 * "cast `validation`, pull out `icons`, resolve the name" isn't repeated five times over. */
export function resolveFieldIcon(field: Pick<FormField, "validation">, slot: "prefix" | "suffix"): LucideIcon | null {
  const icons = (field.validation as { icons?: { prefix?: string | null; suffix?: string | null } } | null)?.icons;
  return resolveFormIcon(icons?.[slot]);
}
