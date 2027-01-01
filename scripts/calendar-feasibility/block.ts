/**
 * Blocks a period on the test car's calendar on Getaround or Turo (Phase 1.5 feasibility).
 *
 *   npm run calendar:block -- --platform <getaround|turo> --from 2027-01-10T10:00 --to 2027-01-12T10:00            # dry run
 *   npm run calendar:block -- --platform <getaround|turo> --from 2027-01-10T10:00 --to 2027-01-12T10:00 --confirm  # really saves
 *
 * Times are Europe/Paris, on the half hour. Options: --headed (visible browser);
 * Getaround: --reason <check_up|repairs|connect_issues|booked|other> (default other);
 * Turo: --car "<name as listed>" (default "Citroen C3 PICASSO").
 *
 * Without --confirm this is a dry run: the probe's write guard stays on, the form is filled and
 * checked, then closed. With --confirm, only the save's own write to the platform is let through,
 * and the block is then checked in the calendar's own data after a reload.
 * The script refuses to save if the period overlaps any existing event (booking or block).
 */
const { chromium } = require('playwright-extra');
const stealth = require('puppeteer-extra-plugin-stealth')();
import { promises as fs } from 'fs';
import * as path from 'path';
import { Locator, Page, Request, Route } from 'playwright';
import { detectChallenge, detectLoggedOut, diffCookies, guardRequests, RequestDecision } from './probe';
import {
  decryptSession, encryptSession, loadKey, metaPath, parsePlatform, readEncryptedSession, sessionDir, sessionPath,
  writePrivateFile,
} from './session-crypto';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

// ── Time helpers (Europe/Paris) ──────────────────────────────────────────────

const TZ = 'Europe/Paris';
interface Local { y: number; mo: number; d: number; h: number; mi: number; text: string }

function parseLocal(name: string): Local {
  const text = arg(name);
  const m = text?.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/);
  if (!m) throw new Error(`--${name} must look like 2027-01-10T10:00 (Paris time)`);
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  if (mi !== 0 && mi !== 30) throw new Error(`--${name}: Getaround only offers times on the half hour`);
  return { y, mo, d, h, mi, text: text! };
}

/** The UTC instant of a Paris wall-clock time. */
function parisToDate(t: Local): Date {
  const guess = Date.UTC(t.y, t.mo - 1, t.d, t.h, t.mi);
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(new Date(guess)).map(p => [p.type, p.value]));
  const asParis = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute);
  return new Date(guess - (asParis - guess));
}

const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October',
  'November', 'December'];
/** How the form shows a date, e.g. "Sun 10 January". */
const formDate = (t: Local) => `${WEEKDAY[new Date(Date.UTC(t.y, t.mo - 1, t.d)).getUTCDay()]} ${t.d} ${MONTH[t.mo - 1]}`;
const formTime = (t: Local) => `${String(t.h).padStart(2, '0')}:${String(t.mi).padStart(2, '0')}`;
const isoDay = (t: Local) => `${t.y}-${String(t.mo).padStart(2, '0')}-${String(t.d).padStart(2, '0')}`;

// ── Calendar events API (read-only GET, same origin) ─────────────────────────

interface CalEvent { id: number; event_type: string; starts_at: string; ends_at: string }

async function readEvents(page: Page, carId: string, fromDay: string, toDay: string): Promise<CalEvent[]> {
  const url = `/api/internal/dashboard/cars/${carId}/events?starts_on=${fromDay}&ends_on=${toDay}&detailed=true`;
  const res = await page.evaluate(async (u: string) => {
    const r = await fetch(u, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
    return { status: r.status, body: r.ok ? await r.json() : null };
  }, url);
  if (res.status !== 200 || !res.body) throw new Error(`events API answered HTTP ${res.status}`);
  return (res.body.events ?? []).map((e: CalEvent) => ({ id: e.id, event_type: e.event_type, starts_at: e.starts_at, ends_at: e.ends_at }));
}

const overlaps = (e: CalEvent, from: Date, to: Date) => Date.parse(e.starts_at) < to.getTime() && Date.parse(e.ends_at) > from.getTime();

// ── Form filling ─────────────────────────────────────────────────────────────

/** Picks a day in the form's inline month picker, moving month by month if needed. */
async function pickDate(page: Page, form: Locator, trigger: Locator, t: Local, steps: string[]): Promise<void> {
  await trigger.click({ timeout: 10_000 });
  const wanted = `${MONTH[t.mo - 1]} ${t.y}`;
  const title = form.getByText(/^[A-Z][a-z]+ \d{4}$/).first();
  await title.waitFor({ timeout: 8_000 });
  for (let i = 0; i < 24 && (await title.innerText()).trim() !== wanted; i++) {
    const [ty, tm] = [(await title.innerText()).trim().split(' ')[1], (await title.innerText()).trim().split(' ')[0]];
    const shownIndex = +ty * 12 + MONTH.indexOf(tm);
    const navButtons = title.locator('xpath=..').getByRole('button');
    await (shownIndex < t.y * 12 + t.mo - 1 ? navButtons.last() : navButtons.first()).click();
    await page.waitForTimeout(300);
  }
  if ((await title.innerText()).trim() !== wanted) throw new Error(`could not reach ${wanted} in the date picker`);
  await form.getByRole('button', { name: String(t.d), exact: true }).click({ timeout: 8_000 });
  steps.push(`picked ${formDate(t)}`);
  await page.waitForTimeout(500);
}

async function pickTime(page: Page, trigger: Locator, t: Local, steps: string[]): Promise<void> {
  // The time list: visible elements whose text is exactly the wanted time, minus the form's own fields.
  const option = page.getByText(formTime(t), { exact: true }).filter({ visible: true })
    .and(page.locator(':not(.input-trigger)'));
  // Right after a date is picked, the first click only closes the date picker; a second one opens the list.
  for (let attempt = 1; attempt <= 2 && !(await option.count()); attempt++) {
    await trigger.click({ timeout: 10_000 });
    await option.first().waitFor({ timeout: 3_000 }).catch(() => undefined);
  }
  if (!(await option.count())) throw new Error(`the time list did not offer ${formTime(t)}`);
  await option.first().scrollIntoViewIfNeeded();
  await option.first().click({ timeout: 8_000 });
  steps.push(`picked ${formTime(t)}`);
  await page.waitForTimeout(500);
}

// ── Shared run context ───────────────────────────────────────────────────────

interface Ctx {
  page: Page; meta: any; outDir: string; confirm: boolean;
  from: Local; to: Local; fromAt: Date; toAt: Date;
  steps: string[]; report: Record<string, unknown>;
  allowSave(on: boolean): void;
  saveRequests: { method: string; path: string; body: string }[];
}

async function openCalendar(x: Ctx, url: string): Promise<void> {
  const response = await x.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  await x.page.waitForLoadState('networkidle', { timeout: 25_000 }).catch(() => undefined);
  const challenge = await detectChallenge(x.page, response?.status() ?? null);
  const loggedOut = challenge ? null : await detectLoggedOut(x.page);
  if (challenge || loggedOut) throw new Error(`STOPPED: ${challenge ?? `session not valid (${loggedOut})`}`);
}

// ── Getaround ────────────────────────────────────────────────────────────────

async function runGetaround(x: Ctx): Promise<void> {
  const { page, from, to, fromAt, toAt, steps, report } = x;
  const reason = arg('reason') ?? 'other';
  if (!['check_up', 'repairs', 'connect_issues', 'booked', 'other'].includes(reason)) throw new Error(`unknown --reason ${reason}`);
  const carId = String(x.meta.calendarUrl).match(/\/cars\/(\d+)\//)?.[1];
  if (!carId) throw new Error(`no car id in the recorded calendar URL ${x.meta.calendarUrl}`);
  report.carId = carId;
  report.reason = reason;
  await openCalendar(x, x.meta.calendarUrl);

  // 1. The period must be free.
  const before = await readEvents(page, carId, isoDay(from), isoDay(to));
  const clash = before.filter(e => overlaps(e, fromAt, toAt));
  report.eventsInRangeBefore = before;
  if (clash.length) throw new Error(`REFUSED: the period overlaps ${clash.length} existing event(s): ` +
    clash.map(e => `${e.event_type} ${e.starts_at} → ${e.ends_at}`).join('; '));
  steps.push(`period is free (${before.length} event(s) on those days, none overlapping)`);

  // 2. Fill the "Car unavailable" form.
  await page.getByRole('button', { name: 'plus', exact: true }).click({ timeout: 10_000 });
  const form = page.locator('.owner-event-form');
  await form.waitFor({ timeout: 8_000 });
  steps.push('opened the "Car unavailable" form');
  const triggers = form.locator('.input-trigger');
  if (await triggers.count() !== 4) throw new Error(`expected 4 date/time fields, found ${await triggers.count()}`);
  const allDay = form.locator('input[type="checkbox"]');
  if (await allDay.isChecked()) throw new Error('"All day" is on; expected it off');

  await pickDate(page, form, triggers.nth(0), from, steps);
  await pickTime(page, triggers.nth(1), from, steps);
  await pickDate(page, form, triggers.nth(2), to, steps);
  await pickTime(page, triggers.nth(3), to, steps);
  await form.locator('select').selectOption(reason);
  steps.push(`reason set to ${reason}`);

  // 3. Check what the form now shows, field by field.
  const shown = (await triggers.allInnerTexts()).map(s => s.trim());
  const expected = [formDate(from), formTime(from), formDate(to), formTime(to)];
  report.formShows = shown;
  if (shown.join('|') !== expected.join('|')) throw new Error(`form shows ${shown.join(' ')}, expected ${expected.join(' ')}`);
  steps.push(`form checked: ${shown.join(' ')}`);
  await form.screenshot({ path: path.join(x.outDir, 'form-before-save.png') });

  if (!x.confirm) {
    await page.keyboard.press('Escape');
    steps.push('DRY RUN: closed without saving (pass --confirm to save)');
    report.result = 'DRY RUN OK';
    return;
  }
  // 4. Save, then check with the calendar's own data after a reload.
  x.allowSave(true);
  const saved = page.waitForResponse(r => r.request().method() !== 'GET' && /getaround\.com$/.test(new URL(r.url()).host)
    && !new URL(r.url()).pathname.startsWith('/tracking'), { timeout: 20_000 });
  await form.getByRole('button', { name: 'Save', exact: true }).click({ timeout: 10_000 });
  steps.push('clicked Save');
  const res = await saved;
  x.allowSave(false);
  report.saveResponse = { method: res.request().method(), path: new URL(res.url()).pathname, status: res.status() };
  steps.push(`Save answered HTTP ${res.status()}`);
  await page.waitForTimeout(1500);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => undefined);
  const afterEvents = await readEvents(page, carId, isoDay(from), isoDay(to));
  report.eventsInRangeAfter = afterEvents;
  const mine = afterEvents.find(e => Date.parse(e.starts_at) === fromAt.getTime() && Date.parse(e.ends_at) === toAt.getTime()
    && !before.some(b => b.id === e.id));
  report.createdEvent = mine ?? null;
  report.result = mine ? 'BLOCKED AND VERIFIED' : `SAVED (HTTP ${res.status()}) BUT NOT FOUND after reload`;
  steps.push(mine ? `verified after reload: event ${mine.id} (${mine.event_type}) ${mine.starts_at} → ${mine.ends_at}`
    : 'not found in the calendar after reload');
}

// ── Turo ─────────────────────────────────────────────────────────────────────

/**
 * Turo reads with POST. These are let through as reads (the probe's guard would block them, and the
 * calendar then never loads). /api/fleet/unavailabilities is also where a block is saved, so there
 * only the lookup body {dates, vehicleId} counts as a read.
 */
function turoReadPost(pathname: string, body: string): boolean {
  if (/^\/api\/fleet\/(vehicles|calendar)$/.test(pathname) || /^\/api\/fleet\/insights\//.test(pathname)) return true;
  if (pathname === '/api/guess_country' || pathname.startsWith('/cdn-cgi/')) return true;
  if (pathname === '/api/fleet/unavailabilities') {
    try { return Object.keys(JSON.parse(body)).sort().join(',') === 'dates,vehicleId'; } catch { return false; }
  }
  return false;
}

/** One day's slice of a Turo unavailability, as /api/fleet/calendar gives it (times are "HH:MM", Paris). */
export interface TuroSlice { id: number; date: string; start: { time: string; terminal?: boolean };
  end: { time: string; terminal?: boolean }; reservationStatus?: string | null; unavailabilityReason?: string | null }

/** A Paris "YYYY-MM-DD" + "HH:MM" as an instant; a non-terminal 23:59 end means "until midnight". */
function turoInstant(date: string, time: string, isOpenEnd = false): number {
  const [y, mo, d] = date.split('-').map(Number);
  const [h, mi] = time.split(':').map(Number);
  if (isOpenEnd && h === 23 && mi === 59) return parisToDate({ y, mo, d: d + 1, h: 0, mi: 0, text: '' }).getTime();
  return parisToDate({ y, mo, d, h, mi, text: '' }).getTime();
}

export function sliceInterval(s: TuroSlice): [number, number] {
  if (!/^\d{2}:\d{2}$/.test(s.start.time) || !/^\d{2}:\d{2}$/.test(s.end.time))
    throw new Error(`REFUSED: unexpected Turo time format (${s.start.time} → ${s.end.time})`);
  return [turoInstant(s.date, s.start.time), turoInstant(s.date, s.end.time, !s.end.terminal)];
}

/** Slices that overlap [from, to). */
export function turoClashes(slices: TuroSlice[], from: Date, to: Date): TuroSlice[] {
  return slices.filter(s => { const [a, b] = sliceInterval(s); return a < to.getTime() && b > from.getTime(); });
}

/**
 * A new unavailability (id not in `before`) whose terminal start is `from`, whose terminal end is `to`,
 * and that has a slice on every day in between.
 */
export function findCreated(after: TuroSlice[], before: TuroSlice[], from: Date, to: Date, days: string[]):
  { id: number; start: string; end: string; days: string[] } | null {
  const ids = [...new Set(after.map(s => s.id))].filter(id => !before.some(b => b.id === id));
  for (const id of ids) {
    const mine = after.filter(s => s.id === id).sort((a, b) => a.date.localeCompare(b.date));
    const first = mine.find(s => s.start.terminal);
    const last = mine.find(s => s.end.terminal);
    if (!first || !last) continue;
    const startAt = turoInstant(first.date, first.start.time);
    const endAt = turoInstant(last.date, last.end.time);
    const covered = new Set(mine.map(s => s.date));
    if (startAt === from.getTime() && endAt === to.getTime() && days.every(d => covered.has(d)))
      return { id, start: `${first.date} ${first.start.time}`, end: `${last.date} ${last.end.time}`, days: [...covered] };
  }
  return null;
}

/** Every calendar day from one Paris date to another, inclusive, as YYYY-MM-DD. */
export function daysBetween(fromDay: string, toDay: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${fromDay}T12:00:00Z`); t <= Date.parse(`${toDay}T12:00:00Z`); t += 864e5)
    out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

const dayLabel = (t: Local) => new Date(Date.UTC(t.y, t.mo - 1, t.d, 12)).toUTCString().replace(/^(\w+), (\d+) (\w+) (\d+).*$/, '$1 $3 $2 $4');
const turoDate = (t: Local) => `${String(t.d).padStart(2, '0')}/${String(t.mo).padStart(2, '0')}/${t.y}`;

async function runTuro(x: Ctx): Promise<void> {
  const { page, from, to, fromAt, toAt, steps, report } = x;
  const car = arg('car') ?? 'Citroen C3 PICASSO';

  // The page's own calendar responses, kept to check the period before and after.
  const calendars: { vehicleIds: number[]; days: { date: string; unavailabilities: Omit<TuroSlice, 'date'>[] }[] }[] = [];
  page.on('response', async r => {
    if (new URL(r.url()).pathname !== '/api/fleet/calendar' || r.status() !== 200) return;
    try {
      const body = await r.json();
      const dto = JSON.parse(r.request().postData() ?? '{}');
      for (const v of body.fleetCalendar ?? []) calendars.push({ vehicleIds: dto.vehicleIds ?? [], days: v.dailyData ?? [] });
    } catch { /* ignore */ }
  });
  const dismissTip = async () => {
    const tip = page.getByText(/accord$/).first();
    if (await tip.isVisible().catch(() => false)) await tip.click({ timeout: 5_000 }).catch(() => undefined);
  };
  const openCar = async (): Promise<number> => {
    calendars.length = 0;
    await page.keyboard.press('Escape');
    await page.getByText(car, { exact: false }).first().click({ timeout: 10_000 });
    await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => undefined);
    await page.waitForTimeout(1000);
    const single = calendars.find(c => c.vehicleIds.length === 1);
    if (!single) throw new Error(`the calendar of "${car}" did not load`);
    return single.vehicleIds[0];
  };
  /** Unavailabilities of the car touching the wanted days, from the single-car calendar data. */
  const inRange = (vehicleId: number): TuroSlice[] => {
    const seen = new Map<string, TuroSlice>(); // one slice per (id, day); pages can repeat a day
    for (const c of calendars.filter(c => c.vehicleIds.length === 1 && c.vehicleIds[0] === vehicleId))
      for (const d of c.days) if (d.date >= isoDay(from) && d.date <= isoDay(to))
        for (const u of d.unavailabilities ?? []) seen.set(`${u.id}|${d.date}`, { ...u, date: d.date });
    return [...seen.values()];
  };
  const wantedDays = daysBetween(isoDay(from), isoDay(to));
  const coveredDays = (vehicleId: number) => calendars.filter(c => c.vehicleIds[0] === vehicleId)
    .flatMap(c => c.days.map(d => d.date)).filter(d => d >= isoDay(from) && d <= isoDay(to));

  await openCalendar(x, x.meta.calendarUrl);
  const vehicleId = await openCar();
  report.vehicleId = vehicleId;
  steps.push(`opened the calendar of "${car}" (vehicle ${vehicleId})`);
  const loaded = new Set(coveredDays(vehicleId));
  if (!wantedDays.every(d => loaded.has(d))) throw new Error('the loaded calendar does not cover all the wanted days');

  // 1. The period must be free.
  const before = inRange(vehicleId);
  report.unavailabilitiesBefore = before;
  const clash = turoClashes(before, fromAt, toAt);
  if (clash.length) throw new Error(`REFUSED: the period overlaps existing unavailability(ies): ` +
    clash.map(u => `${u.id} (${u.reservationStatus ?? u.unavailabilityReason ?? '?'}) ${u.date} ${u.start.time}→${u.end.time}`).join('; '));
  steps.push(`period is free (${new Set(before.map(u => u.id)).size} unavailability(ies) on those days, none overlapping)`);

  // 2. Select the start day, open the "Indisponibilité" tab, then the add form.
  await dismissTip();
  await page.locator('[data-testid="car-calendar-body"]').getByRole('button', { name: dayLabel(from), exact: true })
    .click({ timeout: 10_000 });
  await dismissTip();
  steps.push(`selected ${dayLabel(from)}`);
  await page.getByText('Indisponibilité', { exact: true }).click({ timeout: 10_000 });
  await page.getByRole('button', { name: /des indisponibilités$/ }).click({ timeout: 10_000 });
  const form = page.locator('form').filter({ has: page.locator('select[name="startTime"]') });
  await form.waitFor({ timeout: 8_000 });
  steps.push('opened the add-unavailability form');

  // Continuous period ("timespan"), not daily hours ("time").
  // The mode radios sit above the <form>, in the same panel.
  const timespan = page.locator('input#timespan');
  if (!(await timespan.isChecked())) { await page.locator('label[for="timespan"]').click(); }
  if (!(await timespan.isChecked())) throw new Error('could not switch to the continuous-period mode');
  if (await page.locator('input#repeat').isChecked()) throw new Error('"repeat every week" is on; expected it off');

  const pickTuroDate = async (name: 'startDate' | 'endDate', t: Local) => {
    const button = form.locator(`button[name="${name}"]`);
    if ((await button.getAttribute('value')) === turoDate(t)) return;
    await button.click({ timeout: 10_000 });
    const day = page.locator(`[data-testid="${dayLabel(t)}"]`);
    const next = page.locator('[data-testid="day-picker-next-month-button"]');
    const prev = page.locator('[data-testid="day-picker-prev-month-button"]');
    await next.waitFor({ state: 'visible', timeout: 8_000 }); // the picker is open
    // Move month by month, in the right direction, by reading the picker's title ("janvier 2027").
    const FR_MONTHS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre',
      'novembre', 'décembre'];
    // The innermost element holding both month buttons is the picker; its title is read there, not the page's.
    const picker = page.locator('div').filter({ has: next }).filter({ has: prev }).last();
    const title = picker.getByText(new RegExp(`^(${FR_MONTHS.join('|')}) \\d{4}$`, 'i')).filter({ visible: true }).first();
    for (let i = 0; i < 24 && !(await day.isVisible().catch(() => false)); i++) {
      const [m, y] = (await title.innerText({ timeout: 5_000 })).trim().toLowerCase().split(' ');
      const shown = +y * 12 + FR_MONTHS.indexOf(m);
      const wanted = t.y * 12 + t.mo - 1;
      if (shown === wanted) break;
      await (shown < wanted ? next : prev).click({ timeout: 5_000 });
      await page.waitForTimeout(300);
    }
    await page.waitForTimeout(400); // let the picker finish opening
    await day.scrollIntoViewIfNeeded().catch(() => undefined);
    const clicked = await day.click({ timeout: 5_000 }).then(() => true).catch(() => false);
    if (!clicked) { await dismissTip(); await day.click({ timeout: 5_000 }); }
    steps.push(`picked ${name} ${turoDate(t)}`);
    await page.waitForTimeout(500);
  };
  const minutes = (t: Local) => String(t.h * 60 + t.mi);
  await pickTuroDate('startDate', from);
  await form.locator('select[name="startTime"]').selectOption(minutes(from));
  await pickTuroDate('endDate', to);
  await form.locator('select[name="endTime"]').selectOption(minutes(to));
  steps.push(`times set to ${formTime(from)} and ${formTime(to)}`);

  // 3. Check what the form now holds.
  const shown = {
    startDate: await form.locator('button[name="startDate"]').getAttribute('value'),
    startTime: await form.locator('select[name="startTime"]').inputValue(),
    endDate: await form.locator('button[name="endDate"]').getAttribute('value'),
    endTime: await form.locator('select[name="endTime"]').inputValue(),
  };
  const expected = { startDate: turoDate(from), startTime: minutes(from), endDate: turoDate(to), endTime: minutes(to) };
  report.formShows = shown;
  if (JSON.stringify(shown) !== JSON.stringify(expected))
    throw new Error(`form holds ${JSON.stringify(shown)}, expected ${JSON.stringify(expected)}`);
  const submit = form.locator('button[type="submit"]');
  report.submitLabel = (await submit.innerText()).trim();
  steps.push(`form checked: ${shown.startDate} ${formTime(from)} → ${shown.endDate} ${formTime(to)}; button "${report.submitLabel}"`);
  await form.screenshot({ path: path.join(x.outDir, 'form-before-save.png') });

  if (!x.confirm) {
    await page.locator('[data-testid="close-button"]').first().click({ timeout: 5_000 }).catch(() => page.keyboard.press('Escape'));
    steps.push('DRY RUN: closed without saving (pass --confirm to save)');
    report.result = 'DRY RUN OK';
    return;
  }

  // 4. Save, then reload and check in the calendar's own data.
  x.allowSave(true);
  const saved = page.waitForResponse(r => r.request().method() !== 'GET' && /turo\.com$/.test(new URL(r.url()).host)
    && new URL(r.url()).pathname.startsWith('/api/') && !turoReadPost(new URL(r.url()).pathname, r.request().postData() ?? ''),
  { timeout: 20_000 });
  await submit.click({ timeout: 10_000 });
  steps.push(`clicked "${report.submitLabel}"`);
  const res = await saved;
  await page.waitForTimeout(1500);
  x.allowSave(false);
  report.saveResponse = { method: res.request().method(), path: new URL(res.url()).pathname, status: res.status() };
  steps.push(`save answered HTTP ${res.status()}`);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle', { timeout: 25_000 }).catch(() => undefined);
  await openCar();
  const afterList = inRange(vehicleId);
  report.unavailabilitiesAfter = afterList;
  const mine = findCreated(afterList, before, fromAt, toAt, wantedDays);
  report.createdEvent = mine;
  report.result = mine ? 'BLOCKED AND VERIFIED' : `SAVED (HTTP ${res.status()}) BUT NOT FOUND after reload`;
  steps.push(mine ? `verified after reload: unavailability ${mine.id} ${mine.start} → ${mine.end} (days ${mine.days.join(', ')})`
    : `not found after reload (on those days: ${afterList.map(u => `${u.id} ${u.date} ${u.start.time}→${u.end.time}`).join('; ') || 'nothing'})`);
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const platform = parsePlatform(arg('platform'));
  const from = parseLocal('from');
  const to = parseLocal('to');
  const fromAt = parisToDate(from);
  const toAt = parisToDate(to);
  if (toAt <= fromAt) throw new Error('--to must be after --from');
  if (fromAt.getTime() < Date.now()) throw new Error('--from is in the past');
  const confirm = flag('confirm');

  const key = loadKey();
  const meta = JSON.parse(await fs.readFile(metaPath(platform), 'utf8'));
  const state = JSON.parse(decryptSession(await readEncryptedSession(platform), platform, key));
  const host = platform === 'turo' ? /(^|\.)turo\.com$/ : /(^|\.)getaround\.com$/;

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = path.join(sessionDir(), '..', 'feasibility', platform, `${stamp}-block${confirm ? '' : '-dry'}`);
  await fs.mkdir(outDir, { recursive: true, mode: 0o700 });

  chromium.use(stealth);
  const browser = await chromium.launch({ headless: !flag('headed') });
  const context = await browser.newContext({ storageState: state, locale: 'fr-FR', timezoneId: TZ,
    viewport: { width: 1440, height: 1000 } });

  // The probe's guard, plus Turo's reads-by-POST, plus (only after the save click) the platform's own API write.
  const decisions: RequestDecision[] = [];
  const probeGuard = guardRequests(decisions);
  let allowSave = false;
  const saveRequests: Ctx['saveRequests'] = [];
  await context.route('**/*', async (route: Route, request: Request) => {
    const url = new URL(request.url());
    const method = request.method();
    const body = request.postData() ?? '';
    const isWrite = !['GET', 'HEAD', 'OPTIONS'].includes(method);
    if (platform === 'turo' && method === 'POST' && host.test(url.host) && turoReadPost(url.pathname, body)) {
      decisions.push({ method, host: url.host, path: url.pathname, decision: 'allowed: read via POST' });
      return route.continue();
    }
    const platformApiWrite = platform === 'turo' ? url.pathname.startsWith('/api/') : !url.pathname.startsWith('/tracking');
    if (allowSave && isWrite && host.test(url.host) && platformApiWrite) {
      decisions.push({ method, host: url.host, path: url.pathname, decision: 'allowed: confirmed save' });
      saveRequests.push({ method, path: url.pathname, body: body.slice(0, 2000) });
      return route.continue();
    }
    return probeGuard(route, request);
  });

  const page = await context.newPage();
  const steps: string[] = [];
  const report: Record<string, unknown> = {
    platform, mode: confirm ? 'CONFIRM' : 'DRY RUN',
    from: `${from.text} ${TZ}`, to: `${to.text} ${TZ}`, fromUtc: fromAt.toISOString(), toUtc: toAt.toISOString(),
    startedAt: new Date().toISOString(), steps,
  };
  const x: Ctx = { page, meta, outDir, confirm, from, to, fromAt, toAt, steps, report, saveRequests,
    allowSave: on => { allowSave = on; } };

  try {
    await (platform === 'turo' ? runTuro(x) : runGetaround(x));
  } catch (err) {
    report.result = (err as Error).message.split('\n')[0];
    // The side panel / form only (dates and buttons, no guest data), to see what got in the way.
    const panel = page.locator(platform === 'turo' ? 'form:has(select[name="startTime"])' : '.owner-event-form').first();
    if (await panel.isVisible().catch(() => false))
      await panel.screenshot({ path: path.join(outDir, 'form-at-error.png') }).catch(() => undefined);
  }
  report.saveRequests = saveRequests;

  // Keep the renewed session, as the probe does (not after a stop: challenge or logged out).
  const after = await context.storageState();
  const diff = diffCookies(state.cookies, after.cookies);
  report.sessionRenewedAndSaved = !String(report.result).startsWith('STOPPED') && diff.changed + diff.added + diff.removed > 0;
  if (report.sessionRenewedAndSaved) {
    await writePrivateFile(sessionPath(platform), JSON.stringify(encryptSession(platform, JSON.stringify(after), key)));
    await writePrivateFile(metaPath(platform), JSON.stringify({ ...meta, renewedAt: new Date().toISOString() }, null, 2));
  }
  await browser.close();

  report.writesAllowed = decisions.filter(d => d.decision.startsWith('allowed: confirmed'));
  report.platformWritesBlocked = decisions.filter(d => d.decision.startsWith('BLOCKED') && host.test(d.host));
  await fs.writeFile(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log(JSON.stringify({ result: report.result, steps, createdEvent: report.createdEvent ?? null,
    saveResponse: report.saveResponse ?? null, saveRequests, outDir }, null, 2));
  if (!/^(DRY RUN OK|BLOCKED AND VERIFIED)$/.test(String(report.result))) process.exitCode = 1;
}

if (require.main === module) {
  main().catch(err => {
    console.error(`Block failed: ${(err as Error).message.split('\n')[0]}`);
    process.exit(1);
  });
}
