// Times as the dashboard shows them. Every function takes `now` in
// milliseconds, so a view passes the shell's clock and a test passes a fixed
// one. An empty or unparseable timestamp gives an empty string.

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Dec 2", with the year when it isn't `now`'s: "Nov 30, 2025". */
export const shortDate = (at: number, now: number): string => {
  const date = new Date(at);
  const text = `${months[date.getMonth()]} ${date.getDate()}`;
  return date.getFullYear() === new Date(now).getFullYear()
    ? text
    : `${text}, ${date.getFullYear()}`;
};

/**
 * How long ago, as short as a row can carry it: "just now", "5m", "3h",
 * "6d", then the date past two weeks ("Nov 18"). A future time, from clock
 * skew, is "just now".
 */
export const relativeTime = (iso: string, now: number): string => {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "";
  const elapsed = now - at;
  if (elapsed < 2 * minute) return "just now";
  if (elapsed < hour) return `${Math.round(elapsed / minute)}m`;
  if (elapsed < day) return `${Math.round(elapsed / hour)}h`;
  if (elapsed < 14 * day) return `${Math.round(elapsed / day)}d`;
  return shortDate(at, now);
};

/** `relativeTime` as a phrase: "5m ago", "just now", or "Nov 18" for a date. */
export const timeAgo = (iso: string, now: number): string => {
  const text = relativeTime(iso, now);
  return /\d[mhd]$/.test(text) ? `${text} ago` : text;
};

/** How long since, for a claim: "for 12m", "for 3h". */
export const heldFor = (iso: string, now: number): string => {
  const text = relativeTime(iso, now);
  return /\d[mhd]$/.test(text) ? `for ${text}` : text === "just now" ? "just now" : `since ${text}`;
};

/** The full local time, for a tooltip: "2026-12-02 14:05". */
export const fullTime = (iso: string): string => {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return iso;
  const date = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

/** The label of the day group a time falls in: "Today", "Yesterday", or its date. */
export const dayLabel = (iso: string, now: number): string => {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "";
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  if (at >= start.getTime()) return "Today";
  if (at >= start.getTime() - day) return "Yesterday";
  return shortDate(at, now);
};

/** The label of the month group a time falls in: "December 2026". */
export const monthLabel = (iso: string): string => {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "";
  return new Date(at).toLocaleDateString("en", { month: "long", year: "numeric" });
};
