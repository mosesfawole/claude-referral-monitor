const HOUR = 60 * 60_000;

// On ordinary days X search goes quiet for 5 to 10 hours, so a shorter limit would warn every day.
export const X_OUTAGE_MS = 12 * HOUR;
// A longer break between scans means monitoring was paused, which says nothing about X.
const SCAN_BREAK_MS = 3 * HOUR;

// Returns the outage to remember, and the Telegram message that is due, if any.
export function checkXOutage(outage, { answered, failed, lastAnswer, lastScan, now }) {
  if (answered) {
    return { message: outage?.warnedAt && 'X search is working again. Alerts from X are back on.' };
  }
  if (!failed) return { outage };
  const paused = now - Date.parse(lastScan) > SCAN_BREAK_MS;
  const known = Date.parse(outage?.since ?? lastAnswer);
  const since = Number.isFinite(known) && (!paused || outage?.warnedAt) ? known : now;
  const next = { ...outage, since: new Date(since).toISOString() };
  if (next.warnedAt || now - since < X_OUTAGE_MS) return { outage: next };
  const hours = Math.floor((now - since) / HOUR);
  return {
    outage: { ...next, warnedAt: new Date(now).toISOString() },
    message: `X search has not worked for ${hours} hours, so new passes posted on X may be missed. Most alerts come from X.\n\nThe monitor keeps trying and will message you when X is back. Other sources are still being checked.`,
  };
}
