import test from 'node:test';
import assert from 'node:assert/strict';
import { keywordSearchDue, retryAfterTime, retryTime } from './source-schedule.mjs';
import { weirError } from './weir-error.mjs';
import { scanXSearch } from './x-search.mjs';

const now = Date.parse('2026-12-27T10:00:00Z');
const minutes = count => now + count * 60_000;
const refusal = (status, reason, headers = {}) => Response.json({ error: { code: 'x', details: { reason } } }, { status, headers });

test('scans every five minutes make at most 48 keyword searches a day', () => {
  let last, searches = 0;
  for (let time = now; time < now + 86_400_000; time += 5 * 60_000) {
    // Scans start a few seconds early or late.
    const actual = time + (searches % 2 ? -8_000 : 8_000);
    if (keywordSearchDue(last, actual)) { searches += 1; last = new Date(actual).toISOString(); }
  }
  assert.equal(searches, 48);
});

test('a busy X search is retried when the provider says, not half an hour later', async () => {
  const request = async url => url.endsWith('/usage')
    ? Response.json({ data: { freeGrant: { remaining: 100 } } })
    : refusal(429, 'free_capacity', { 'retry-after': '240' });
  const error = await scanXSearch('test-key', {}, now, request).catch(caught => caught);
  assert.match(error.message, /HTTP 429: free_capacity$/);
  assert.equal(retryTime(error, now), minutes(4));
});

test('a refusal without a usable retry time waits 30 minutes', async () => {
  assert.equal(retryTime(await weirError('X', refusal(429, 'free_capacity'), now), now), minutes(30));
  assert.equal(retryTime(await weirError('X', new Response('busy', { status: 503, headers: { 'retry-after': 'soon' } }), now), now), minutes(30));
});

test('Reddit refusing the provider is checked once a day', async () => {
  const error = await weirError('Reddit', refusal(503, 'reddit_refusing', { 'retry-after': '60' }), now);
  assert.equal(retryTime(error, now), minutes(24 * 60));
});

test('public sources keep their longer waits, and bot challenges wait six hours', () => {
  assert.equal(retryTime({ status: 429, retryAt: minutes(1) }, now), minutes(30));
  assert.equal(retryTime({ status: 429, retryAt: minutes(90) }, now), minutes(90));
  assert.equal(retryTime({ status: 429, challenged: true }, now), minutes(360));
  assert.equal(retryTime({ status: 403 }, now), minutes(360));
  assert.equal(retryTime({ status: 402, trustRetryAfter: true }, now), minutes(360));
  assert.equal(retryTime(new Error('network'), now), undefined);
});

test('unexpected provider text is kept out of the public log', async () => {
  const error = await weirError('X', refusal(429, 'Key wk_123 is busy'), now);
  assert.equal(error.message, 'X returned HTTP 429');
  assert.equal(retryAfterTime(null, now), undefined);
});
