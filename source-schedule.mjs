const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

// Weir serves free accounts in order of use: past 50 searches in 24 hours an account only gets
// what the others leave. One search every 30 minutes (48 a day) stays inside the better group.
// Scans run every 5 minutes, so 29 minutes means every sixth scan even with a little jitter.
export const KEYWORD_SEARCH_GAP_MS = 29 * MINUTE;

export function keywordSearchDue(lastSearch, now) {
  const last = Date.parse(lastSearch);
  return !Number.isFinite(last) || now - last >= KEYWORD_SEARCH_GAP_MS;
}

// Returns when to try a failed source again, or undefined to try on the next scan.
export function retryTime(error, now) {
  if (![402, 429, 403, 404, 503].includes(error.status)) return undefined;
  const asked = Number.isFinite(error.retryAt) ? error.retryAt : 0;
  if (error.refusing) return Math.max(asked, now + 24 * HOUR);
  if (error.challenged || [402, 403].includes(error.status)) return Math.max(asked, now + 6 * HOUR);
  // The search provider says exactly when capacity returns, so waiting longer only loses passes.
  if (error.trustRetryAfter && asked > 0) return asked;
  return Math.max(asked, now + 30 * MINUTE);
}

export function retryAfterTime(value, now) {
  if (!value) return undefined;
  return /^\d+$/.test(value) ? now + Number(value) * 1000 : Date.parse(value);
}
