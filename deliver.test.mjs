import test from 'node:test';
import assert from 'node:assert/strict';
import { deliver } from './deliver.mjs';

const alert = { telegram: '<b>hi</b>', options: { reply_markup: {} }, discord: '**hi**' };
const down = async () => { throw new Error('Telegram sendMessage failed (HTTP 401)'); };

test('a Telegram failure is reported and does not stop Discord', async t => {
  const log = t.mock.method(console, 'log', () => {});
  const sent = [];
  const message = await deliver(alert, { sendTelegram: down, sendDiscord: async text => { sent.push(text); return true; } });
  assert.equal(message, undefined);
  assert.deepEqual(sent, ['**hi**']);
  assert.equal(log.mock.calls[0].arguments[0], '::warning::Telegram sendMessage failed (HTTP 401)');
});

test('a Discord failure keeps the Telegram message, and losing both is an error', async t => {
  t.mock.method(console, 'log', () => {});
  const calls = [];
  const message = await deliver(alert, { sendTelegram: async (...args) => { calls.push(args); return { message_id: 7 }; }, sendDiscord: async () => false });
  assert.equal(message.message_id, 7);
  assert.deepEqual(calls, [['<b>hi</b>', { reply_markup: {} }]]);
  await assert.rejects(deliver(alert, { sendTelegram: down, sendDiscord: async () => false }), /not delivered/);
});
