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
