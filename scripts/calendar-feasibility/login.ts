
import * as readline from 'readline';
const { chromium } = require('playwright-extra');
const stealth = require('puppeteer-extra-plugin-stealth')()
import {
  encryptSession, loadKey, metaPath, parsePlatform, sessionPath, writePrivateFile,
} from './session-crypto';

const START_URL = {
  turo:      'https://turo.com/',
  getaround: 'https://getaround.com/',
} as const;

function argValue(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function ask(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => rl.question(question, answer => { rl.close(); resolve(answer.trim()); }));
}

async function main(): Promise<void> {
  const platform = parsePlatform(argValue('platform'));
  const key = loadKey(); // fail before opening the browser if the key is missing

  chromium.use(stealth);
  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext({ locale: 'fr-FR', timezoneId: 'Europe/Paris' });
  const page = await context.newPage();
  page.addInitScript(`
        Object.defineProperty(navigator, 'webdriver', { get: () => false });
    `)
  await page.goto(START_URL[platform]);

  console.log(`\n[${platform}] A browser window is open.`);
  console.log('  1. Log in yourself (including two-factor authentication).');
  console.log('  2. Open the calendar page of the test car.');
  console.log('  3. Come back here and press Enter (or type "abort" to save nothing).\n');

  const answer = await ask('Press Enter when the car calendar is on screen: ');
  if (answer.toLowerCase() === 'abort') {
    await browser.close();
    console.log('Aborted — nothing saved.');
    return;
  }

  const pages = context.pages();
  const current = pages[pages.length - 1] ?? page;
  const calendarUrl = current.url();

  const state = await context.storageState();
  await browser.close();

  const encrypted = encryptSession(platform, JSON.stringify(state), key);
  await writePrivateFile(sessionPath(platform), JSON.stringify(encrypted));

  const expiries = state.cookies
    .map(c => c.expires)
    .filter(e => e > 0)
    .sort((a, b) => a - b);
  const meta = {
    platform,
    savedAt:             encrypted.savedAt,
    calendarUrl,
    cookieCount:         state.cookies.length,
    sessionOnlyCookies:  state.cookies.filter(c => c.expires <= 0).length,
    earliestCookieExpiry: expiries.length ? new Date(expiries[0] * 1000).toISOString() : null,
    latestCookieExpiry:   expiries.length ? new Date(expiries[expiries.length - 1] * 1000).toISOString() : null,
  };
  await writePrivateFile(metaPath(platform), JSON.stringify(meta, null, 2));

  console.log(`\nSaved encrypted session: ${sessionPath(platform)}`);
  console.log(`Calendar URL recorded:   ${calendarUrl}`);
  console.log(`Cookies: ${meta.cookieCount} (${meta.sessionOnlyCookies} session-only), ` +
    `earliest expiry ${meta.earliestCookieExpiry ?? 'n/a'}`);
}

main().catch(err => {
  console.error(`Login failed: ${(err as Error).message}`);
  process.exit(1);
});
