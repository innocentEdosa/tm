"use client";

// International phone field: country selector + national number, reporting a normalized E.164 value (or "" while
// the entry isn't a valid number). Validation is libphonenumber-js — the same library the API normalizes with, so
// what's accepted here is what the server accepts.
import { useEffect, useMemo, useRef, useState } from "react";
import { getCountriesForTimezone } from "countries-and-timezones";
import * as Flags from "country-flag-icons/react/3x2";
import { AsYouType, getCountries, getCountryCallingCode, parsePhoneNumberFromString, type CountryCode } from "libphonenumber-js";

export interface PhoneInputProps {
  id: string;
  label: string;
  /** Called with E.164 (`+2348012345678`) when the entry is a valid number, otherwise "". */
  onChange: (e164: string) => void;
  disabled?: boolean;
  error?: string;
  autoFocus?: boolean;
  /** Not required: no asterisk, and an empty field is fine. */
  optional?: boolean;
  /** Pre-fills (and follows later external changes to) the field — E.164 or legacy free text. Omit for an
   * uncontrolled field that starts empty. */
  value?: string;
  /** For free-text profile fields: while the entry isn't a valid number, report what was typed instead of "" so
   * partial/legacy input isn't lost. Sign-in phones leave this off and only ever receive E.164 or "". */
  emitRaw?: boolean;
}

/** Best guess of where the user is, without any network call: browser time zone first (reflects physical location
 * far better than the UI language), then the locale's region, then US. */
function detectCountry(): CountryCode {
  const valid = new Set(getCountries() as string[]);
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const region = new Intl.Locale(navigator.language).region;
    const fromTz = tz ? getCountriesForTimezone(tz as Parameters<typeof getCountriesForTimezone>[0]).map((c) => c.id as string) : [];
    const hit = (region && fromTz.includes(region) ? region : fromTz[0]) as string | undefined;
    if (hit && valid.has(hit)) return hit as CountryCode;
    if (region && valid.has(region)) return region as CountryCode;
  } catch {
    /* fall through */
  }
  return "US";
}

/** Digits only, plus a single leading "+" for international form. Letters, spaces, dashes and brackets are dropped
 * (pasting "(801) 234-5678" still works — it just arrives as 8012345678). */
function sanitizeNational(raw: string): string {
  const plus = raw.trimStart().startsWith("+") ? "+" : "";
  return plus + raw.replace(/\D/g, "");
}

function Flag({ code, className }: { code: string; className?: string }) {
  const Svg = (Flags as unknown as Record<string, React.ComponentType<{ className?: string; "aria-hidden"?: boolean }> | undefined>)[code];
  return Svg ? <Svg className={className} aria-hidden /> : <span className={className} />;
}

export default function PhoneInput({ id, label, onChange, disabled, error, autoFocus, optional, value, emitRaw }: PhoneInputProps) {
  const [country, setCountry] = useState<CountryCode>("US");
  const [national, setNational] = useState("");
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);

  const lastEmitted = useRef<string | undefined>(undefined);

  // Declared before the effect below so a value passed in on first render wins over the location default.
  useEffect(() => setCountry(detectCountry()), []);

  // Show a value handed in from outside (edit forms load it asynchronously). Skipped when it is just our own
  // last emission echoing back, so typing never gets rewritten under the cursor.
  useEffect(() => {
    if (value === undefined || value === lastEmitted.current) return;
    lastEmitted.current = value;
    if (!value) {
      setNational("");
      return;
    }
    const parsed = parsePhoneNumberFromString(value, detectCountry());
    if (parsed?.country) {
      setCountry(parsed.country);
      setNational(parsed.nationalNumber);
    } else {
      setNational(sanitizeNational(value));
    }
  }, [value]);

  // Close on outside click / Escape.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const countries = useMemo(() => {
    const names = new Intl.DisplayNames(["en"], { type: "region" });
    return getCountries()
      .map((code) => ({ code, name: names.of(code) ?? code, dial: getCountryCallingCode(code) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase().replace(/^\+/, "");
    if (!q) return countries;
    return countries.filter((c) => c.name.toLowerCase().includes(q) || c.code.toLowerCase() === q || c.dial.startsWith(q));
  }, [countries, query]);

  const selected = countries.find((c) => c.code === country);

  function emit(nextCountry: CountryCode, nextNational: string) {
    const parsed = parsePhoneNumberFromString(nextNational, nextCountry);
    const out = parsed && parsed.isValid() ? parsed.number : emitRaw ? nextNational : "";
    lastEmitted.current = out;
    onChange(out);
  }

  function pick(next: CountryCode) {
    setCountry(next);
    setOpen(false);
    setQuery("");
    emit(next, national);
  }

  return (
    <div>
      <label htmlFor={id} className="field-label">
        {label}
        {!optional && <span className="field-required"> *</span>}
      </label>
      <div ref={rootRef} className="relative">
        <div className="flex items-stretch gap-2">
          <button
            type="button"
            aria-label={`Country code, ${selected?.name ?? country} +${selected?.dial ?? ""}`}
            aria-haspopup="listbox"
            aria-expanded={open}
            disabled={disabled}
            onClick={() => setOpen((o) => !o)}
            className="field-input !flex !w-auto shrink-0 items-center gap-1.5 whitespace-nowrap !px-2.5 cursor-pointer"
          >
            <Flag code={country} className="h-3.5 w-5 rounded-[2px] shadow-[0_0_0_1px_rgba(0,0,0,0.08)]" />
            <span className="tabular-nums text-sm">+{selected?.dial}</span>
            <svg aria-hidden viewBox="0 0 24 24" className="h-3.5 w-3.5 shrink-0 text-slate-400" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="m6 9 6 6 6-6" />
            </svg>
          </button>
          <input
            id={id}
            name="phone"
            type="tel"
            inputMode="tel"
            autoComplete="tel-national"
            className="field-input min-w-0 flex-1"
            placeholder="Phone number"
            required={!optional}
            autoFocus={autoFocus}
            disabled={disabled}
            aria-invalid={error ? true : undefined}
            value={national}
            onChange={(e) => {
              const clean = sanitizeNational(e.target.value);
              // A number typed/pasted in international form ("+234 801…") selects its country and keeps only the
              // national part in the field. While the country is still ambiguous (e.g. "+1"), leave it as typed;
              // libphonenumber still validates it as an international number.
              if (clean.startsWith("+")) {
                const typed = new AsYouType();
                typed.input(clean);
                const detected = typed.getCountry();
                const nationalPart = typed.getNumber()?.nationalNumber;
                if (detected && nationalPart) {
                  setCountry(detected);
                  setNational(nationalPart);
                  emit(detected, nationalPart);
                  return;
                }
              }
              setNational(clean);
              emit(country, clean);
            }}
          />
        </div>
        {open && (
          <div className="absolute left-0 right-0 z-30 mt-1 overflow-hidden rounded-lg border border-border bg-white shadow-lg sm:right-auto sm:w-80">
            <input
              type="search"
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                // Enter here picks the top match; it must never submit the surrounding form.
                if (e.key === "Enter") {
                  e.preventDefault();
                  if (filtered[0]) pick(filtered[0].code);
                }
              }}
              placeholder="Search country or code"
              aria-label="Search countries"
              className="w-full border-b border-border px-3 py-2.5 text-base outline-none"
            />
            <ul role="listbox" aria-label="Countries" className="max-h-60 overflow-y-auto overscroll-contain py-1">
              {filtered.length === 0 && <li className="px-3 py-2 text-sm text-slate-500">No matches</li>}
              {filtered.map((c) => (
                <li key={c.code} role="option" aria-selected={c.code === country}>
                  <button
                    type="button"
                    onClick={() => pick(c.code)}
                    className={`flex w-full items-center gap-3 px-3 py-2.5 text-left text-sm hover:bg-slate-50 ${c.code === country ? "bg-slate-50 font-medium" : ""}`}
                  >
                    <Flag code={c.code} className="h-4 w-6 shrink-0 rounded-[2px] shadow-[0_0_0_1px_rgba(0,0,0,0.08)]" />
                    <span className="min-w-0 flex-1 truncate">{c.name}</span>
                    <span className="tabular-nums text-slate-500">+{c.dial}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
      {error && <p className="field-error">{error}</p>}
    </div>
  );
}
