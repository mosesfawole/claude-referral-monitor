import test from 'node:test';
import assert from 'node:assert/strict';
import { checkXOutage } from './x-outage.mjs';

const start = Date.parse('2026-12-27T10:00:00Z');
const iso = time => new Date(time).toISOString();
const HOUR = 3_600_000;

// Runs a scan every five minutes; `answers` and `running` take the hours since the start.
function replay(hours, answers, running = () => true) {
  const messages = [];
  let outage, lastAnswer = iso(start), lastScan = iso(start);
  for (let now = start; now <= start + hours * HOUR; now += 5 * 60_000) {
    const hour = (now - start) / HOUR;
    if (!running(hour)) continue;
    const answered = answers(hour);
    const result = checkXOutage(outage, { answered, failed: !answered, lastAnswer, lastScan, now });
    outage = result.outage;
    if (answered) lastAnswer = iso(now);
    lastScan = iso(now);
    if (result.message) messages.push([hour, result.message]);
  }
  return messages;
}

test('a long X outage sends one warning and one message when X is back', () => {
  const messages = replay(60, hour => hour === 0 || hour >= 50);
  assert.deepEqual(messages.map(([hour]) => hour), [12, 50]);
  assert.match(messages[0][1], /not worked for 12 hours/);
  assert.match(messages[1][1], /working again/);
});

test('an ordinary quiet stretch sends nothing', () => {
  assert.deepEqual(replay(48, hour => hour % 10 === 0), []);
});

test('time paused from Telegram is not counted as an outage', () => {
  const messages = replay(60, hour => hour === 0, hour => hour < 1 || hour >= 30);
  assert.deepEqual(messages.map(([hour]) => hour), [42]);
});

test('waiting between searches changes nothing, and a first run without history starts counting', () => {
  const outage = { since: iso(start) };
  assert.deepEqual(checkXOutage(outage, { now: start + 20 * HOUR }), { outage });
  assert.deepEqual(checkXOutage(undefined, { failed: true, now: start }), { outage: { since: iso(start) } });
});
