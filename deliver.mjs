import { sendDiscord } from './discord.mjs';
import { sendTelegram } from './telegram.mjs';

// Either channel is enough. Throws only when neither accepted the alert, so the next scan retries it.
export async function deliver({ telegram, options, discord }, services = { sendTelegram, sendDiscord }) {
  const message = await services.sendTelegram(telegram, options).catch(error => {
    // GitHub shows ::warning:: lines on the run page. Telegram errors never contain credentials.
    console.log(`::warning::${error.message}`);
  });
  const onDiscord = await services.sendDiscord(discord);
  if (!message && !onDiscord) {
    if (!process.env.DISCORD_WEBHOOK_URL?.trim()) console.log('::warning::Discord is not set up: the DISCORD_WEBHOOK_URL secret is missing');
    throw new Error('Alert was not delivered to Telegram or Discord');
  }
  return message;
}
