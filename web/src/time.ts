// Relative/absolute timestamp formatting, mirroring internal/tui/reltime.go's
// formatTime: under 6h shows a relative label, same-day shows "today HH:MM",
// otherwise an absolute date. Input is the canonical ISO-ms string the API
// returns (created_at/updated_at); an empty or unparseable value is returned
// verbatim so a time is never dropped.

const RELATIVE_WINDOW_MS = 6 * 60 * 60 * 1000;

function pad2(n: number): string {
  return n.toString().padStart(2, "0");
}

function hhmm(d: Date): string {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function sameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

// AGE_ABSOLUTE_MS is where the work list stops counting elapsed time and names the
// date instead. Thirty days: inside a month "18d" still tells you how cold a row
// is, and past it the count stops meaning anything you'd act on.
const AGE_ABSOLUTE_MS = 30 * 86_400_000;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// formatAge is the work list's own timestamp: the shortest string that still says
// how long a row has sat. It is deliberately not formatTime — that one mirrors
// internal/tui/reltime.go and goes absolute after six hours, which on a backlog
// this old printed "2026-07-07 12:45" on nearly every row: the widest string on the
// card, minute-precise about something three weeks cold. Here the unit degrades as
// the row does (m, h, d) and only becomes a date past AGE_ABSOLUTE_MS. No "ago" —
// every row in the column is elapsed time, so the word never distinguishes two rows.
// 0 means "no timestamp" and renders empty rather than as 1970.
export function formatAge(ms: number, now: Date = new Date()): string {
  if (ms <= 0) return "";
  const d = now.getTime() - ms;
  // A future timestamp (clock skew) reads as brand new rather than as a negative age.
  if (d < 60_000) return "now";
  if (d < 3_600_000) return `${Math.floor(d / 60_000)}m`;
  if (d < 86_400_000) return `${Math.floor(d / 3_600_000)}h`;
  if (d < AGE_ABSOLUTE_MS) return `${Math.floor(d / 86_400_000)}d`;
  const t = new Date(ms);
  const date = `${t.getDate()} ${MONTHS[t.getMonth()]}`;
  // The year only appears when it isn't the current one — on a list where almost
  // everything is from this year, printing it on every row says nothing.
  return t.getFullYear() === now.getFullYear() ? date : `${date} ${t.getFullYear() % 100}`;
}

export function formatTime(iso: string, now: Date = new Date()): string {
  if (!iso) return iso;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const t = new Date(ms);
  const d = now.getTime() - ms;

  // Only past timestamps get a relative label; a future time (clock skew) falls
  // through to the absolute branch, matching reltime.go.
  if (d >= 0) {
    if (d < 60_000) return "just now";
    if (d < 3_600_000) return `${Math.floor(d / 60_000)}m ago`;
    if (d < RELATIVE_WINDOW_MS) return `${Math.floor(d / 3_600_000)}h ago`;
  }
  if (sameDay(t, now)) return `today ${hhmm(t)}`;
  const date = `${t.getFullYear()}-${pad2(t.getMonth() + 1)}-${pad2(t.getDate())}`;
  return `${date} ${hhmm(t)}`;
}
