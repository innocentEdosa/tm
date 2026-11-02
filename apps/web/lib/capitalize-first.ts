/** Display-only: user-typed titles are stored as typed, but headings should start with a capital. */
export function capitalizeFirst(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}
