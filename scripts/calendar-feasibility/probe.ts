
const { chromium } = require('playwright-extra');
const stealth = require('puppeteer-extra-plugin-stealth')()


import { promises as fs } from 'fs';
import * as path from 'path';
import { Page, Request, Route } from 'playwright';
import {
  decryptSession, encryptSession, loadKey, metaPath, parsePlatform, Platform,
  readEncryptedSession, sessionDir, sessionPath, writePrivateFile,
} from './session-crypto';

// ── Arguments ────────────────────────────────────────────────────────────────

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

// ── Redaction ────────────────────────────────────────────────────────────────

const MONTHS_DAYS = (
  'january february march april may june july august september october november december ' +
  'jan feb mar apr jun jul aug sep sept oct nov dec monday tuesday wednesday thursday friday ' +
  'saturday sunday mon tue tues wed thu thur thurs fri sat sun am pm'
).split(' ');

// Modern UI words missing from the 1934 web2 list. None is a first name.
const UI_EXTRAS = (
  'turo getaround online offline email e-mail login logout signup sign-in signin log-in ' +
  'app apps dashboard calendar calendars availability unavailable available unavailability ' +
  'settings listing listings vehicle vehicles car cars host hosting hosts trip trips booking bookings ' +
  'reservation reservations checkout check-in checkin menu faq ok eur usd km kms mi ' +
  'wifi gps ev suv mpv ios android cookies cookie privacy ' +
  'as is in on at to of or an it be do no up we us me my if so by all new add edit view more less'
).split(' ');

// First names that are also ordinary words: always hidden.
const NAME_WORDS = new Set((
  'rose jade iris olive marine ambre violet lily lili pearl ruby amber hope grace faith joy june ' +
  'will bill mark sandy dawn summer autumn rocky frank grant chase hunter april eve penny rob pat ' +
  'sue jack jean ali sam max leo noah adam nina lea lou luna mia emma eden ivy dean glen gene ' +
  'earl heath miles neil ray rex roy sky star tom victor bob don guy joe ken ted sol nour aya ' +
  'ines imane sara sarah ryan axel jules louis paul rene rené yves marc luc lucas hugo alice claire'
).split(' '));

export async function buildAllowlist(carName: string): Promise<Set<string>> {
  const allowed = new Set<string>();
  const names = new Set<string>();
  const addNames = (txt: string) => txt.split('\n').forEach(w => w && names.add(w.toLowerCase()));
  try {
    const web2 = await fs.readFile('/usr/share/dict/web2', 'utf8');
    for (const w of web2.split('\n')) {
      if (!w) continue;
      if (w[0] === w[0].toUpperCase() && w[0] !== w[0].toLowerCase()) names.add(w.toLowerCase());
    }
    addNames(await fs.readFile('/usr/share/dict/propernames', 'utf8'));
    for (const w of web2.split('\n')) {
      if (w && w === w.toLowerCase() && w.length >= 2 && !names.has(w)) allowed.add(w);
    }
  } catch {
    // No system word list (e.g. in the server container): the bundled copy is used instead.
    const bundled = path.join(__dirname, 'allowlist.txt');
    (await fs.readFile(bundled, 'utf8')).split('\n').forEach(w => w && allowed.add(w));
  }
  for (const w of NAME_WORDS) allowed.delete(w);
  for (const w of [...MONTHS_DAYS, ...UI_EXTRAS]) allowed.add(w);
  for (const w of carName.toLowerCase().split(/[^a-z0-9]+/)) if (w) allowed.add(w);
  return allowed;
}

const PHONE_RE = /\+?\d[\d\s().-]{7,}\d/g;
const EMAIL_RE = /[^\s@<>"']+@[^\s@<>"']+\.[a-z]{2,}/gi;
const BLOCK = '\u2588';

/** A word, or its base form (plural, past tense, -ing), is in the allowlist and is not a first name. */
function isAllowedWord(w: string, allowed: Set<string>): boolean {
  if (NAME_WORDS.has(w)) return false;
  if (allowed.has(w)) return true;
  const bases = [
    w.replace(/ies$/, 'y'), w.replace(/es$/, ''), w.replace(/s$/, ''),
    w.replace(/ed$/, ''), w.replace(/d$/, ''), w.replace(/ing$/, ''), w.replace(/ing$/, 'e'),
    w.replace(/ied$/, 'y'), w.replace(/([a-z])\1ed$/, '$1'), w.replace(/([a-z])\1ing$/, '$1'),
  ];
  return bases.some(b => b !== w && b.length >= 2 && allowed.has(b) && !NAME_WORDS.has(b));
}

// IPv4, and IPv6 (3+ colons, so clock times like 10:30:00 are kept).
const IP_RE = /\b\d{1,3}(?:\.\d{1,3}){3}\b|\b(?:[0-9a-f]{0,4}:){3,7}[0-9a-f]{0,4}/gi;

/** Replaces every word that is not provably safe with blocks of the same length. */
export function redactText(text: string, allowed: Set<string>): string {
  if (text.trim().split(/\s+/).length > 25) return text.replace(/\S/g, BLOCK); // messages, reviews
  return text
    .replace(EMAIL_RE, m => BLOCK.repeat(m.length))
    .replace(IP_RE, m => BLOCK.repeat(m.length))
    .replace(PHONE_RE, m => BLOCK.repeat(m.length))
    .replace(/\p{L}[\p{L}'’-]*/gu, word => {
      if (word.length === 1) return word;
      const lower = word.toLowerCase().replace(/['’]s$/, '');
      const parts = lower.split(/['’-]/).filter(Boolean);
      return parts.every(p => p.length === 1 || isAllowedWord(p, allowed)) ? word : BLOCK.repeat(word.length);
    });
}

/**
 * Redacts an accessibility outline line by line. The YAML structure (indent,
 * "- role", attributes like [level=2]) is kept; only the text is redacted,
 * and link targets are hidden.
 */
export function redactOutline(outline: string, allowed: Set<string>): string {
  return outline.split('\n').map(line => {
    if (/^\s*- \/url:/.test(line)) return line.replace(/\/url: .*/, '/url: [hidden]');
    const m = line.match(/^(\s*- [a-z]+(?:\s*\[[^\]]*\])*)(.*)$/);
    return m ? m[1] + redactText(m[2], allowed) : redactText(line, allowed);
  }).join('\n');
}

/** Redacts the live DOM's text (token by token) right before a screenshot. */
export async function redactPage(page: Page, allowed: Set<string>): Promise<void> {
  for (const frame of page.frames()) {
    const texts: string[] = await frame.evaluate(() => {
      const w = window as unknown as { __probeNodes: Text[] };
      const walker = document.createTreeWalker(document.body ?? document.documentElement, NodeFilter.SHOW_TEXT);
      w.__probeNodes = [];
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if ((n.textContent ?? '').trim()) w.__probeNodes.push(n as Text);
      }
      // Attribute text that can be rendered (tooltips, placeholders)
      document.querySelectorAll('[title],[placeholder],[aria-label]').forEach(el => {
        el.removeAttribute('title'); el.removeAttribute('placeholder');
      });
      return w.__probeNodes.map(n => n.textContent ?? '');
    }).catch(() => [] as string[]);
    if (!texts.length) continue;
    const redacted = texts.map(t => redactText(t, allowed));
    await frame.evaluate((values: string[]) => {
      const w = window as unknown as { __probeNodes: Text[] };
      w.__probeNodes.forEach((n, i) => { n.textContent = values[i]; });
    }, redacted).catch(() => undefined);
  }
}

// ── Detection ────────────────────────────────────────────────────────────────

const CHALLENGE_FRAME_RE = /recaptcha|hcaptcha|challenges\.cloudflare|turnstile|captcha-delivery|datadome|perimeterx|px-captcha|arkoselabs|funcaptcha|geo\.captcha/i;
const CHALLENGE_TEXT_RE = /verify (that )?you are (a )?human|are you a robot|press (&|and) hold|unusual (traffic|activity)|security check|je ne suis pas un robot|v[ée]rification de s[ée]curit[ée]|confirm it'?s you|verify your identity/i;
const LOGIN_URL_RE = /\/(login|log-in|signin|sign-in|sign_in|connexion|users\/sign_in|auth)(\/|\?|$)/i;

const BLOCK_TEXT_RE = /ray id|you have been blocked|sorry, you have been blocked|access denied|vous avez été bloqué|accès refusé|pourquoi ai-je été bloqué/i;

export async function detectChallenge(page: Page, httpStatus: number | null): Promise<string | null> {
  if (httpStatus !== null && httpStatus >= 400) {
    const text = await page.locator('body').innerText({ timeout: 5_000 }).catch(() => '');
    const m = text.match(BLOCK_TEXT_RE);
    return m ? `blocked page, HTTP ${httpStatus} ("${m[0]}")` : `HTTP ${httpStatus}`;
  }
  const frame = page.frames().find(f => CHALLENGE_FRAME_RE.test(f.url()));
  if (frame) return `challenge frame (${new URL(frame.url()).host})`;
  const body = await page.locator('body').innerText({ timeout: 5_000 }).catch(() => '');
  const m = body.match(CHALLENGE_TEXT_RE);
  return m ? `challenge text ("${m[0]}")` : null;
}

export async function detectLoggedOut(page: Page): Promise<string | null> {
  if (LOGIN_URL_RE.test(new URL(page.url()).pathname + '/')) return `redirected to ${new URL(page.url()).pathname}`;
  const pw = page.locator('input[type="password"]');
  if (await pw.first().isVisible().catch(() => false)) return 'password field visible';
  return null;
}

// ── Network write guard ──────────────────────────────────────────────────────

const AUTH_REFRESH_RE = /(refresh|token|session|oauth|\/auth\/|silent)/i;

export interface RequestDecision { method: string; host: string; path: string; decision: string }

export function guardRequests(decisions: RequestDecision[]) {
  return async (route: Route, request: Request) => {
    const method = request.method();
    const url = new URL(request.url());
    const rec = (decision: string) => decisions.push({ method, host: url.host, path: url.pathname, decision });
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return route.continue();

    if (AUTH_REFRESH_RE.test(url.pathname)) { rec('allowed: session refresh'); return route.continue(); }

    const body = request.postData() ?? '';
    if (/graphql/i.test(url.pathname) || /"query"\s*:/.test(body)) {
      if (!/\bmutation\b/.test(body)) { rec('allowed: read-only GraphQL query'); return route.continue(); }
      rec('BLOCKED: GraphQL mutation'); return route.abort('blockedbyclient');
    }
    rec('BLOCKED: write request'); return route.abort('blockedbyclient');
  };
}

// ── Click guard ──────────────────────────────────────────────────────────────

/** Any control whose name looks like a final action is refused, whatever the caller asks. */
export const FORBIDDEN_CLICK_RE =
  /save|confirm|submit|validat|apply|create|add|block|book|publish|update|send|ok\b|done|enregistr|confirm|valid|ajout|bloqu|cr[ée]er|appliqu|envoy|mettre à jour|terminer/i;

async function safeClick(page: Page, role: 'button' | 'combobox' | 'option', name: string, note: string[]): Promise<void> {
  const target = page.getByRole(role, { name, exact: true });
  const accessibleName = (await target.getAttribute('aria-label').catch(() => null))
    ?? (await target.innerText({ timeout: 5_000 }).catch(() => '')) ?? '';
  const label = `${name} ${accessibleName}`.trim();
  if (FORBIDDEN_CLICK_RE.test(label)) throw new Error(`Refused to click "${label}": looks like a final save/confirm`);
  await target.click({ timeout: 10_000 });
  note.push(`clicked ${role} "${name}"`);
}

// ── Session renewal ──────────────────────────────────────────────────────────

type Cookie = { name: string; domain: string; path: string; value: string; expires: number };
const cookieKey = (c: Cookie) => `${c.domain}|${c.path}|${c.name}`;

export function diffCookies(before: Cookie[], after: Cookie[]) {
  const b = new Map(before.map(c => [cookieKey(c), c]));
  let changed = 0, added = 0, extended = 0;
  for (const c of after) {
    const old = b.get(cookieKey(c));
    if (!old) { added++; continue; }
    if (old.value !== c.value) changed++;
    if (c.expires > old.expires + 60) extended++;
  }
  const removed = before.filter(c => !after.some(a => cookieKey(a) === cookieKey(c))).length;
  return { changed, added, removed, extended };
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const platform: Platform = parsePlatform(arg('platform'));
  const where = arg('where') ?? 'mac';
  const carName = arg('car') ?? '';
  const key = loadKey();

  const meta = JSON.parse(await fs.readFile(metaPath(platform), 'utf8'));
  const url: string = arg('url') ?? meta.calendarUrl;
  if (!url) throw new Error('No calendar URL recorded; pass --url');

  const state = JSON.parse(decryptSession(await readEncryptedSession(platform), platform, key));
  const allowed = await buildAllowlist(carName);

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = path.join(sessionDir(), '..', 'feasibility', platform, `${stamp}-${where}`);
  await fs.mkdir(outDir, { recursive: true, mode: 0o700 });

  const decisions: RequestDecision[] = [];
  chromium.use(stealth)
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ storageState: state, locale: 'fr-FR', timezoneId: 'Europe/Paris' });
  await context.route('**/*', guardRequests(decisions));
  
  const page = await context.newPage();
  
  const report: Record<string, unknown> = {
    platform, where, startedAt: new Date().toISOString(),
    sessionSavedAt: meta.savedAt,
    sessionAgeHours: Math.round((Date.now() - Date.parse(meta.savedAt)) / 36e5 * 10) / 10,
    requestedUrl: url,
  };

  try {
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    report.httpStatus = response?.status() ?? null;
    await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => { report.networkIdle = false; });
    report.finalUrl = page.url();

    const challenge = await detectChallenge(page, report.httpStatus as number | null);
    const loggedOut = challenge ? null : await detectLoggedOut(page);
    report.challenge = challenge;
    report.loggedOut = loggedOut;
    report.result = challenge ? 'STOPPED: blocked or security check' : loggedOut ? 'SESSION NOT VALID' : 'PAGE OPENED';

    // Accessibility outline first (reads the DOM), then redact and screenshot.
    const outline = await page.locator('body').ariaSnapshot({ timeout: 10_000 }).catch(e => `(unavailable: ${e.message})`);
    await fs.writeFile(path.join(outDir, 'outline-redacted.txt'), redactOutline(outline, allowed), { mode: 0o600 });

    if (arg('open-dialog') && !challenge && !loggedOut) {
      const steps: string[] = [];
      report.dialog = { steps };
      await safeClick(page, 'button', arg('open-dialog')!, steps);
      const urlBefore = page.url();
      const modal = page.getByRole('dialog').first();
      const opened = await modal.waitFor({ state: 'visible', timeout: 8_000 }).then(() => true).catch(() => false);
      await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => undefined);
      report.dialogKind = opened ? 'role=dialog' : page.url() !== urlBefore ? `navigated to ${new URL(page.url()).pathname}` : 'no dialog role: whole page captured';
      const dialog = opened ? modal : page.locator('body');
      const dialogOutline = await dialog.ariaSnapshot({ timeout: 10_000 });
      await fs.writeFile(path.join(outDir, 'dialog-outline-redacted.txt'), redactOutline(dialogOutline, allowed), { mode: 0o600 });

      // Time-step evidence from the form controls themselves (no clicks needed).
      report.dialogControls = await dialog.evaluate((root: Element) => {
        const out: unknown[] = [];
        root.querySelectorAll('input, select').forEach(el => {
          const e = el as HTMLInputElement & HTMLSelectElement;
          out.push({
            tag: e.tagName.toLowerCase(), type: e.type, name: e.name || null,
            step: e.getAttribute('step'), min: e.getAttribute('min'), max: e.getAttribute('max'),
            ariaLabel: e.getAttribute('aria-label'),
            options: e.tagName === 'SELECT' ? Array.from(e.options).map(o => o.value).slice(0, 100) : undefined,
          });
        });
        return out;
      });

      if (arg('open-time-picker')) {
        // Open the start-time picker (a plain "HH:MM" value; the guard still applies) and read the offered times.
        const TIME_RE = /^\s*\d{1,2}:\d{2}\s*$/;
        const visibleTimes = async () => (await page.getByText(TIME_RE).allInnerTexts()).map(t => t.trim());
        const before = await visibleTimes();
        const start = page.getByText(TIME_RE).first();
        const label = (await start.innerText()).trim();
        if (FORBIDDEN_CLICK_RE.test(label)) throw new Error(`Refused to click "${label}"`);
        await start.click({ timeout: 10_000 });
        steps.push(`clicked start time "${label}"`);
        await page.getByText(TIME_RE).nth(before.length).waitFor({ state: 'visible', timeout: 8_000 }).catch(() => undefined);
        const options = await visibleTimes();
        const toMin = (t: string) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
        const uniq = [...new Set(options)].sort((a, b) => toMin(a) - toMin(b));
        const gaps = uniq.slice(1).map((t, i) => toMin(t) - toMin(uniq[i]));
        report.timePicker = {
          before, optionCount: uniq.length, first: uniq.slice(0, 6), last: uniq.slice(-3),
          stepMinutes: gaps.length ? Math.min(...gaps) : null, distinctGaps: [...new Set(gaps)],
        };
        const outlineAfter = await page.locator('body').ariaSnapshot({ timeout: 10_000 });
        await fs.writeFile(path.join(outDir, 'time-picker-outline-redacted.txt'), redactOutline(outlineAfter, allowed), { mode: 0o600 });
        await page.keyboard.press('Escape');
        steps.push('pressed Escape (closed the time picker)');
      }

      await redactPage(page, allowed);
      await page.getByText('Car unavailable').first().scrollIntoViewIfNeeded().catch(() => undefined);
      await page.screenshot({ path: path.join(outDir, 'dialog-redacted.png'), fullPage: false,
        mask: [page.locator('img, picture, video, canvas')], maskColor: '#444' });
      await fs.chmod(path.join(outDir, 'dialog-redacted.png'), 0o600);

      // Close without saving: Escape only; the page is discarded right after.
      await page.keyboard.press('Escape');
      steps.push('pressed Escape (closed without saving)');
      report.dialogClosed = !(await dialog.isVisible().catch(() => false));
      await page.reload({ waitUntil: 'domcontentloaded' });
    }

    await redactPage(page, allowed);
    await page.screenshot({
      path: path.join(outDir, 'screenshot-redacted.png'),
      fullPage: true,
      mask: [page.locator('img, picture, video, canvas, svg image, input, textarea, [contenteditable="true"]')],
      maskColor: '#444',
    });
    await fs.chmod(path.join(outDir, 'screenshot-redacted.png'), 0o600);
  } catch (err) {
    report.result = 'ERROR';
    report.error = (err as Error).message.split('\n')[0];
  }

  // Session renewal: save the renewed session (encrypted) if cookies changed.
  const after = await context.storageState();
  const diff = diffCookies(state.cookies, after.cookies);
  report.sessionCookies = diff;
  const pageOk = typeof report.httpStatus === 'number' && report.httpStatus < 400 && report.result === 'PAGE OPENED';
  const renewed = diff.changed + diff.added + diff.removed > 0 && pageOk;
  report.sessionRenewedAndSaved = renewed;
  if (renewed) {
    await writePrivateFile(sessionPath(platform), JSON.stringify(encryptSession(platform, JSON.stringify(after), key)));
    await writePrivateFile(metaPath(platform), JSON.stringify({ ...meta, renewedAt: new Date().toISOString() }, null, 2));
  }

  await browser.close();
  report.requests = {
    writesBlocked: decisions.filter(d => d.decision.startsWith('BLOCKED')),
    writesAllowed: decisions.filter(d => d.decision.startsWith('allowed')),
  };
  await fs.writeFile(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2), { mode: 0o600 });

  console.log(JSON.stringify({ result: report.result, challenge: report.challenge ?? null, loggedOut: report.loggedOut ?? null,
    httpStatus: report.httpStatus ?? null, sessionRenewedAndSaved: renewed, outDir }, null, 2));
}

if (require.main === module) {
  main().catch(err => {
    console.error(`Probe failed: ${(err as Error).message.split('\n')[0]}`);
    process.exit(1);
  });
}
