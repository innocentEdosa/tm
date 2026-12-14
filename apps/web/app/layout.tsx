import type { Metadata, Viewport } from "next";
import QueryProvider from "@/lib/query-provider";
import SessionExpiryGuard from "@/app/_shared/session-expiry-guard";
import { getActiveTheme } from "@/lib/theme-config";
// Design system lock (2026-07-05, Desktop Shell Visual Language spec) — Inter for body/UI text,
// Plus Jakarta Sans for headings/display, JetBrains Mono for monospace — per constitution Principle
// V: this becomes the binding standard for all screens going forward.
//
// Self-hosted via `@fontsource/*` (the actual woff2 files, installed like any other dependency)
// rather than `next/font/google` — that loader fetches font metadata/CSS from fonts.googleapis.com
// at *build* time, and a network blip or rate-limit reaching Google from the build sandbox crashes
// the whole build (`next/dist/compiled/@next/font/dist/google`'s regex match against the fetched
// response returns null and the loader throws `Cannot read properties of null (reading '1')` —
// confirmed from a real Vercel build failure, not a hypothetical). Self-hosting removes that network
// dependency from the build entirely; this failure mode becomes impossible regardless of Google
// Fonts' status. Each weight file is its own import (fontsource ships one file per weight) to match
// the exact weight set `next/font` was requesting (400/500/600/700 for the two sans fonts, 400/500/
// 600 for the mono). The resulting `--font-*-loaded` custom properties (globals.css's `:root`) carry
// the same names `next/font`'s own `variable` option used to generate, so nothing downstream
// (`--font-sans`/`--font-heading`/`--font-mono` in the `@theme` block) needed to change.
import "@fontsource/inter/400.css";
import "@fontsource/inter/500.css";
import "@fontsource/inter/600.css";
import "@fontsource/inter/700.css";
import "@fontsource/plus-jakarta-sans/400.css";
import "@fontsource/plus-jakarta-sans/500.css";
import "@fontsource/plus-jakarta-sans/600.css";
import "@fontsource/plus-jakarta-sans/700.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import "@fontsource/jetbrains-mono/600.css";
import "./globals.css";

export const metadata: Metadata = {
  title: "GlacierHCM",
  description: "Training, assessments, and skills — aligned to business outcomes.",
};

// Mobile-First Adaptation: explicit, rather than relying on Next's own default — makes the intent
// (phones/tablets render at their real CSS width, not a desktop-width viewport scaled down) a
// decision in this codebase instead of implicit framework behavior.
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // UI Theme Switching — resolved server-side so the right theme is already on `<html>` for first
  // paint (no client-side flash of the wrong theme). `data-theme="navy"` is the default; "violet"
  // is the alternate (globals.css's base `:root` styles, overridden by the `[data-theme="navy"]`
  // block when navy is active).
  const theme = await getActiveTheme();

  return (
    <html lang="en" data-theme={theme}>
      <body className="antialiased">
        <SessionExpiryGuard />
        <QueryProvider>{children}</QueryProvider>
      </body>
    </html>
  );
}
