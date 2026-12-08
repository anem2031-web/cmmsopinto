const DAY_MS = 24 * 60 * 60 * 1_000;
const WEEK_MS = 7 * DAY_MS;
const RIYADH_OFFSET_MS = 3 * 60 * 60 * 1_000;
const FRIDAY_ORIGIN = Date.parse("1970-01-02T00:00:00+03:00");

function timestamp(at: string | Date): number {
  return typeof at === "string" ? Date.parse(at) : at.getTime();
}

/** Riyadh calendar date of a Friday action, suitable for a ticket-family set. */
export function ticketFridayKey(at: string | Date): string | null {
  const local = new Date(timestamp(at) + RIYADH_OFFSET_MS);
  return local.getUTCDay() === 5 ? local.toISOString().slice(0, 10) : null;
}

// Each seven-day period, measured from Friday midnight in Riyadh, starts
// with exactly one Friday. Subtracting two totals clips partial Fridays.
function fridayTimeThrough(at: number): number {
  const sinceOrigin = at - FRIDAY_ORIGIN;
  const weeks = Math.floor(sinceOrigin / WEEK_MS);
  const intoWeek = sinceOrigin - weeks * WEEK_MS;
  return weeks * DAY_MS + Math.min(intoWeek, DAY_MS);
}

/** Elapsed time in [start, end), including Fridays with a family action. */
export function ticketElapsedMs(start: string | Date, end: string | Date, activeFridays: ReadonlySet<string>): number {
  const from = timestamp(start);
  const to = timestamp(end);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return NaN;
  const fridays = fridayTimeThrough(to) - fridayTimeThrough(from);
  if (!fridays) return to - from;
  let elapsed = to - from - fridays;
  activeFridays.forEach(day => {
    const midnight = Date.parse(day + "T00:00:00+03:00");
    if (new Date(midnight + RIYADH_OFFSET_MS).getUTCDay() !== 5) return;
    elapsed += Math.max(0, Math.min(to, midnight + DAY_MS) - Math.max(from, midnight));
  });
  return elapsed;
}
