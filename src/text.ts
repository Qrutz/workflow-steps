/**
 * Small text helpers: identifiers and durations as a person says them.
 * No dependencies. Exposed to adapter rules as `call.h`.
 */

/** `chargeCustomer` → "charge customer", `ship-via` → "ship via". */
export function words(name: string): string {
  return name
    .replace(/^["']|["']$/g, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[-_.]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function cap(s: string): string {
  return s ? s[0]!.toUpperCase() + s.slice(1) : s;
}

export function plural(w: string): string {
  if (/[^aeiou]y$/.test(w)) return `${w.slice(0, -1)}ies`;
  if (/(s|x|ch|sh)$/.test(w)) return `${w}es`;
  return `${w}s`;
}

export function kebab(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1-$2").replace(/_/g, "-").toLowerCase();
}

export function clip(s: string, n: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}

/** A slug for ids: lowercase, dots kept, everything else a dash. */
export function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9.]+/g, "-").replace(/^-|-$/g, "").slice(0, 48);
}

/** Milliseconds as a person says them: 172800000 → "2 days". */
export function durationText(ms: number): string {
  if (ms % 86_400_000 === 0) return `${ms / 86_400_000} day${ms === 86_400_000 ? "" : "s"}`;
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000} hour${ms === 3_600_000 ? "" : "s"}`;
  if (ms % 60_000 === 0) return `${ms / 60_000} minute${ms === 60_000 ? "" : "s"}`;
  return `${ms / 1000} s`;
}

const UNIT_MS: Record<string, number> = {
  ms: 1, msec: 1, msecs: 1, millisecond: 1, milliseconds: 1,
  s: 1000, sec: 1000, secs: 1000, second: 1000, seconds: 1000,
  m: 60_000, min: 60_000, mins: 60_000, minute: 60_000, minutes: 60_000,
  h: 3_600_000, hr: 3_600_000, hrs: 3_600_000, hour: 3_600_000, hours: 3_600_000,
  d: 86_400_000, day: 86_400_000, days: 86_400_000,
  w: 604_800_000, week: 604_800_000, weeks: 604_800_000,
  y: 31_557_600_000, yr: 31_557_600_000, yrs: 31_557_600_000, year: 31_557_600_000, years: 31_557_600_000,
};

/** A duration string in the format Temporal's `Duration` accepts ("2 days", "30s", "1.5h"), as milliseconds. */
export function parseDuration(s: string): number | null {
  const m = /^(-?\d*\.?\d+)\s*([a-z]+)$/i.exec(s.trim());
  if (!m) return null;
  const unit = UNIT_MS[m[2]!.toLowerCase()];
  if (unit === undefined) return null;
  return Math.round(Number(m[1]) * unit);
}

const VERB_LAST = new Map([
  ["modify", "Update"], ["create", "Create"], ["delete", "Delete"], ["update", "Update"],
  ["fill", "Fill"], ["upsert", "Upsert"], ["archive", "Archive"], ["link", "Link"],
]);

/** A noun-then-verb member as verb + noun: `orderModify` → "Update order". Anything else as it reads. */
export function verbNoun(member: string): string {
  const w = words(member).split(" ");
  const last = w[w.length - 1]!;
  const verb = VERB_LAST.get(last);
  if (verb && w.length > 1) return `${verb} ${w.slice(0, -1).join(" ")}`;
  return cap(w.join(" "));
}
