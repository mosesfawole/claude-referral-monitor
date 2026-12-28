import { readFile, writeFile, rename } from 'node:fs/promises';
import { codeHash, extractPasses, isFresh, MAX_PASS_AGE_MS, parseDirectory, parseFeed } from './parsers.mjs';
import { scanXSearch } from './x-search.mjs';
import { scanRedditSearch } from './reddit-search.mjs';
import { keywordSearchDue, retryAfterTime, retryTime } from './source-schedule.mjs';
import { createBudgetedRequest } from './credit-budget.mjs';
import { checkXOutage } from './x-outage.mjs';
import { defaultControls, readControls, publishSnapshot } from './bot-storage.mjs';
import { sendTelegram } from './telegram.mjs';
import { escapeHtml, passCard } from './bot-ui.mjs';

const statePath = new URL('./state.json', import.meta.url);
const state = JSON.parse(await readFile(statePath, 'utf8'));
state.sourceBackoff ??= {};
const now = Date.now();
const today = new Date(now).toISOString().slice(0, 10);
const dryRun = process.argv.includes('--dry-run');
const testDelivery = process.argv.includes('--test-delivery');
const interactive = Boolean(process.env.BLOB_READ_WRITE_TOKEN);
const controls = interactive ? await readControls() : defaultControls;
if (controls.paused) {
  console.log('Monitoring is paused from Telegram. No source requests made.');
  process.exit(0);
}
if (!testDelivery && state.lastScanAt && now - Date.parse(state.lastScanAt) < (controls.intervalMinutes - 2) * 60_000) {
  console.log(`Next scan is not due yet (${controls.intervalMinutes}-minute interval).`);
  process.exit(0);
}
const delivered = [];
const previousScanAt = state.lastScanAt;
const previousXAnswer = state.keywordSearchAt?.x;
let nextXCheckpoint;
let nextRedditCheckpoint;
let publicSearchQuotaLow = false;
const budgetedRequest = createBudgetedRequest(state, now);
state.keywordSearchAt ??= {};
const searchedNow = new Set();
async function keywordSearch(name, search) {
  if (!keywordSearchDue(state.keywordSearchAt[name], now)) return { passes: [], waiting: true };
  try {
    const result = await search();
    // Only an answered search starts the 30-minute gap; a refused one is retried when the provider says.
    state.keywordSearchAt[name] = new Date(now).toISOString();
    searchedNow.add(name);
    return result;
  } catch (error) {
    publicSearchQuotaLow ||= Boolean(error.freeQuotaExhausted);
    throw error;
  }
}
const userAgent = 'ClaudeReferralMonitor/1.0 (+https://github.com/mosesfawole/claude-referral-monitor)';

async function fetchPublic(url) {
  const response = await fetch(url, {
    headers: { 'User-Agent': userAgent, Accept: 'application/rss+xml, application/json, text/html;q=0.9' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    // A bot challenge can arrive as a 429 or 403. Waiting out a rate limit will not clear it.
    const challenged = [response.headers.get('x-vercel-mitigated'), response.headers.get('cf-mitigated')].includes('challenge');
    const error = new Error(`HTTP ${response.status}${challenged ? ', blocked by a bot challenge' : ''}`);
    error.status = response.status;
    error.challenged = challenged;
    error.retryAt = retryAfterTime(response.headers.get('retry-after'), Date.now());
    throw error;
  }
  return { body: await response.text(), date: Date.parse(response.headers.get('date')) || now };
}

async function scanFeed(url) {
  const response = await fetchPublic(url);
  return parseFeed(response.body, now);
}

async function scanXKeywords() {
  const result = await keywordSearch('x', () => scanXSearch(process.env.WEIR_API_KEY, state.xSearch, now, budgetedRequest));
  if (result.checkpoint) nextXCheckpoint = result.checkpoint;
  return result;
}

async function scanRedditKeywords() {
  const result = await keywordSearch('reddit', () => scanRedditSearch(process.env.WEIR_API_KEY, state.redditSearch, now, budgetedRequest));
  if (result.checkpoint) nextRedditCheckpoint = result.checkpoint;
  return result;
}

async function scanSource(source) {
  const retryAt = state.sourceBackoff[source.name];
  if (retryAt && Date.parse(retryAt) > now) {
    throw new Error(`Backing off until ${retryAt}`);
  }
  try {
    const result = await source.scan();
    delete state.sourceBackoff[source.name];
    return Array.isArray(result) ? { passes: result } : result;
  } catch (error) {
    const retryAt = retryTime(error, now);
    if (retryAt) state.sourceBackoff[source.name] = new Date(retryAt).toISOString();
    throw error;
  }
}

async function scanHackerNews() {
  const endpoint = new URL('https://hn.algolia.com/api/v1/search_by_date');
  endpoint.searchParams.set('query', 'claude.ai/referral/');
  endpoint.searchParams.set('hitsPerPage', '100');
  endpoint.searchParams.set('numericFilters', `created_at_i>${Math.ceil((now - MAX_PASS_AGE_MS) / 1000) - 1}`);
  const response = await fetchPublic(endpoint);
  const data = JSON.parse(response.body);
  if (!Array.isArray(data.hits)) throw new Error('Search response missing hits');
  return data.hits.flatMap(hit => extractPasses(
    hit.comment_text || hit.story_text || '',
    `https://news.ycombinator.com/item?id=${hit.objectID}`,
    new Date(hit.created_at),
    now,
  ));
}

async function saveState() {
  if (dryRun) return;
  const temporary = new URL('./state.json.tmp', import.meta.url);
  await writeFile(temporary, JSON.stringify(state, null, 2) + '\n');
  await rename(temporary, statePath);
}

async function telegram(text) {
  return sendTelegram(escapeHtml(text));
}

// Passes go within minutes, so a dropped connection gets one more try straight away.
async function deliver(card) {
  const send = () => sendTelegram(card.text, { reply_markup: card.reply_markup });
  try {
    return await send();
  } catch (error) {
    if (error.code) throw error;
    await new Promise(resolve => setTimeout(resolve, 2_000));
    return send();
  }
}

// Runs after passes are delivered. A warning that cannot be sent is tried again on the next scan.
async function reportXOutage(failed) {
  const { outage, message } = checkXOutage(state.xOutage, {
    answered: searchedNow.has('x'),
    failed: failed.includes('X public keyword search'),
    lastAnswer: previousXAnswer,
    lastScan: previousScanAt,
    now,
  });
  if (message && dryRun) console.log(`Would send: ${message}`);
  if (message && !dryRun) {
    try {
      await telegram(message);
    } catch (error) {
      console.log(`X search notice was not sent (${error.message})`);
      return;
    }
  }
  state.xOutage = outage;
}

const sources = [
  { name: 'Guest pass directory', scan: async () => {
    const response = await fetchPublic('https://claudecoworkcourse.com/claude-guest-passes');
    return parseDirectory(response.body, response.date, now);
  } },
  { name: 'NodeLoc', scan: () => scanFeed('https://www.nodeloc.com/latest.rss') },
  { name: 'Linux.do', scan: () => scanFeed('https://linux.do/latest.rss') },
  { name: 'Hacker News', scan: scanHackerNews },
  { name: 'X public keyword search', scan: scanXKeywords },
  { name: 'Reddit public keyword search', scan: scanRedditKeywords },
];
// Forget waits for sources that are no longer read.
for (const name of Object.keys(state.sourceBackoff)) {
  if (!sources.some(source => source.name === name)) delete state.sourceBackoff[name];
}

const results = await Promise.allSettled(sources.map(scanSource));
const candidates = new Map();
const successful = [];
const failed = [];
results.forEach((result, index) => {
  const name = sources[index].name;
  if (result.status === 'fulfilled') {
    successful.push(name);
    for (const pass of result.value.passes) {
      const hash = codeHash(pass.code);
      const existing = candidates.get(hash);
      if (!existing || pass.published < existing.published) candidates.set(hash, pass);
    }
    console.log(result.value.waiting ? `${name}: OK, next search not due yet` : `${name}: OK, ${result.value.passes.length} recent links`);
  } else {
    failed.push(name);
    console.log(`${name}: unavailable (${result.reason.message})`);
  }
});

state.lastCheckDay = today;
state.lastScanAt = new Date(now).toISOString();
state.sources = { available: successful, unavailable: failed };

try {
  if (publicSearchQuotaLow && !dryRun && state.quotaNoticeMonth !== today.slice(0, 7)) {
    await telegram('Public search is nearing its free monthly credit limit. Some keyword searches are paused until credits reset. Other sources continue.');
    state.quotaNoticeMonth = today.slice(0, 7);
  }
  if (!successful.length) {
    if (!dryRun && state.outageAlertDay !== today) {
      await telegram('Claude referral monitor could not read any public sources. Check the GitHub Actions run for details. The next scheduled run will retry.');
      state.outageAlertDay = today;
    }
    throw new Error('All public sources are unavailable');
  }

  const latestControls = interactive ? await readControls() : controls;
  const fresh = latestControls.paused ? [] : [...candidates]
    .filter(([hash]) => !state.seen[hash] && !latestControls.used.includes(hash.slice(0, 32)))
    .sort(([, a], [, b]) => b.published.localeCompare(a.published));
  let freshCount = 0;
  for (let offset = 0; offset < fresh.length; offset += 5) {
    const sendTime = Date.now();
    const batch = fresh.slice(offset, offset + 5).filter(([, pass]) => isFresh(new Date(pass.published), sendTime));
    if (!batch.length) break;
    freshCount += batch.length;
    if (dryRun) {
      console.log(`Would send one alert containing ${batch.length} fresh passes`);
      continue;
    }
    const passes = batch.map(([hash, pass]) => ({ ...pass, hash: hash.slice(0, 32) }));
    const card = passCard(passes, [], sendTime);
    const message = await deliver(card);
    batch.forEach(([hash], index) => {
      state.seen[hash] = new Date().toISOString();
      delivered.push({ ...passes[index], messageId: message.message_id, batchIndex: index });
    });
    await saveState();
  }
  if (!latestControls.paused && nextXCheckpoint) state.xSearch = nextXCheckpoint;
  if (!latestControls.paused && nextRedditCheckpoint) state.redditSearch = nextRedditCheckpoint;

  if (!latestControls.paused) await reportXOutage(failed);

  if (testDelivery && !dryRun) {
    await telegram(`Cloud monitor is running on GitHub Actions. Your PC can be switched off.\n\nChecks are scheduled every 5 minutes, with possible GitHub scheduling delays. X and Reddit public searches use a daily free-credit budget.\n\nSources currently readable: ${successful.join(', ')}.${failed.length ? `\nTemporarily unavailable: ${failed.join(', ')}.` : ''}`);
    console.log('Cloud Telegram test delivered successfully');
  }

  console.log(`Scan complete: ${successful.length}/${sources.length} sources readable, ${freshCount} new links`);
} catch (error) {
  // Undelivered finds must be searched for again on the next scan, not after the usual gap.
  for (const name of searchedNow) delete state.keywordSearchAt[name];
  throw error;
} finally {
  await saveState();
  // The dashboard snapshot is refreshed every 30 minutes or on a find, to stay inside Vercel Blob's free quota.
  const snapshotDue = !state.snapshotAt || now - Date.parse(state.snapshotAt) >= 28 * 60_000;
  if (interactive && !dryRun && (delivered.length || snapshotDue)) {
    await publishSnapshot(state, delivered);
    state.snapshotAt = new Date(now).toISOString();
    await saveState();
  }
}
