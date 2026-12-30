// The end date a yearly renewal gives the pre-prod keys: `keys renew` sets it and the key
// watch's reminder mail says it. No imports, so the watch Worker can use it.

const DAY = 86_400_000;
const aYearAfter = (ms) => {
  const d = new Date(ms);
  d.setUTCFullYear(d.getUTCFullYear() + 1);
  return Math.floor(d.getTime() / DAY) * DAY;
};

/**
 * The end date every key gets, as 00:00 UTC: a year after the date they end now, which is what
 * the reminder mail says. When that is not about a year from today (long overdue, or every key
 * already renewed), a year from today.
 */
export function newEnd(ends, now) {
  const year = aYearAfter(now);
  if (ends.length > 0) {
    const next = aYearAfter(Math.min(...ends));
    if (next >= year - 30 * DAY && next <= year + 14 * DAY) return next;
  }
  return year;
}
