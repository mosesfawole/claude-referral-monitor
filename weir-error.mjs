import { retryAfterTime } from './source-schedule.mjs';

// Turns a refused Weir call into an error that keeps the provider's own reason, for the scan log.
export async function weirError(label, response, now) {
  const payload = await response.json().catch(() => undefined);
  const reason = payload?.error?.details?.reason ?? payload?.error?.code;
  const safeReason = /^[a-z_]{1,40}$/.test(reason) ? `: ${reason}` : '';
  const error = new Error(`${label} returned HTTP ${response.status}${safeReason}`);
  error.status = response.status;
  error.freeQuotaExhausted = response.status === 402;
  error.refusing = reason === 'reddit_refusing';
  error.trustRetryAfter = true;
  error.retryAt = retryAfterTime(response.headers.get('retry-after'), now);
  return error;
}
