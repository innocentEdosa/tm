import type { DeliveryMode, DurationUnit } from "@/lib/course-api-types";

/** Labels for the "Course information" fields — shared by the manual create page and the AI draft's
 * Course Overview tab so the two can never drift. */
export const DELIVERY_MODE_LABEL: Record<DeliveryMode, string> = {
  in_person: "In person",
  virtual: "Virtual",
  self_paced: "Self-paced",
  blended: "Blended",
};

export const DURATION_UNIT_LABEL: Record<DurationUnit, string> = {
  minutes: "Minutes",
  hours: "Hours",
  days: "Days",
};

