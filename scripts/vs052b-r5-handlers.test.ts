/**
 * Isolated VS-05.2b R5 regression: reconciliation state on the real ClientsTab.
 * Playwright Chromium + local Next + MongoMemoryReplSet.
 * Network faults are injected with page.route.
 * Does not use production Mongo, Atlas, Vercel, or real notifications.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { chromium, type Page, type Request, type Route } from 'playwright';

const PORT = process.env.VS052B_R5_PORT || '3065';
const BASE_URL = `http://localhost:${PORT}`;
const ADMIN_PASSWORD = 'vs052b-r5-admin';
const API = '**/api/clients**';

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

let passed = 0;
let failed = 0;

function clientDoc(i: number, name: string) {
  const updatedAt = new Date(Date.UTC(2026, 11, 1, 12, 0, 0) + i * 1000);
  return {
    name,
    phone: `+38067${String(1000000 + i).slice(-7)}`,
    telegram: '',
    source: 'Сайт',
    visits: [{ date: '10.04.2026', zones: ['Пахви'], notes: '', price: 0 }],
    generalNotes: 'old',
    nextAppointment: '',
    nextAppointmentTime: '',
    nextAppointmentService: '',
    createdAt: updatedAt,
    updatedAt,
  };
}

async function waitForNext(child: ChildProcess) {
  const started = Date.now();
  let output = '';
  child.stdout?.on('data', (chunk) => {
    output += String(chunk);
  });
  child.stderr?.on('data', (chunk) => {
    output += String(chunk);
  });
  while (Date.now() - started < 90_000) {
    if (output.includes('Ready') || output.includes('started server')) return;
    if (child.exitCode != null) {
      throw new Error(`next exited ${child.exitCode}: ${output.slice(-500)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`next did not become ready: ${output.slice(-500)}`);
}

async function until(check: () => boolean | Promise<boolean>, message: string, ms = 8_000) {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(message);
}

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

function card(page: Page, name: string) {
  return page
    .locator('h3.text-lg')
    .filter({ hasText: new RegExp(`^${name}Сайт$`) })
    .locator('xpath=ancestor::div[contains(@class,"rounded-2xl")][1]');
}

function checkId(req: Request) {
  return req.method() === 'GET' ? new URL(req.url()).searchParams.get('id') : null;
}

async function json(route: Route, status: number, body: unknown) {
  await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

async function truncated(route: Route) {
  await route.fulfill({ status: 200, contentType: 'application/json', body: '{"_id":' });
}

async function toast(page: Page, text: string) {
  await page.locator(`text=${text}`).first().waitFor({ timeout: 8_000 });
}

async function saveNote(page: Page, name: string, value: string) {
  const notes = card(page, name).locator('textarea');
  await notes.fill(value);
  await notes.blur();
}

const retryButton = (page: Page) => page.getByRole('button', { name: 'Повторити перевірку' });
const busyButton = (page: Page) => page.getByRole('button', { name: 'Перевірка...' });
const banner = (page: Page) => page.locator('text=Перевіряємо актуальний стан клієнта');

async function expectResolved(page: Page) {
  await until(async () => (await banner(page).count()) === 0, 'pending check banner stuck');
}

async function expectRetryable(page: Page) {
  await until(
    async () => (await retryButton(page).count()) === 1 && (await retryButton(page).isEnabled()),
    'retry check is not available',
  );
}

async function suite(page: Page, col: mongoose.mongo.Collection, label: string) {
  const stored = (name: string) => col.findOne({ name });
  const idOf = async (name: string) => String((await stored(name))!._id);

  const run = async (name: string, fn: () => Promise<void>) => {
    try {
      await col.deleteMany({});
      await col.insertMany([clientDoc(2, 'Anna'), clientDoc(1, 'Ira')]);
      await page.goto(`${BASE_URL}/admin`, { waitUntil: 'networkidle' });
      await page.getByRole('button', { name: 'Клієнти', exact: true }).click();
      await card(page, 'Anna').waitFor({ timeout: 30_000 });
      await fn();
      passed += 1;
      console.log(`PASS [${label}] ${name}`);
    } catch (error) {
      failed += 1;
      console.error(
        `FAIL [${label}] ${name}: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`,
      );
    } finally {
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    }
  };

  for (const late of ['ok', 'error', 'network'] as const) {
    await run(`R5 confirmed save resolves uncertainty before a late ${late} check`, async () => {
      const hold = gate();
      let patches = 0;
      let checks = 0;
      let released = false;
      await page.route(API, async (route) => {
        const req = route.request();
        if (req.method() === 'PATCH') {
          patches += 1;
          if (patches === 1) {
            await route.fetch();
            return truncated(route);
          }
          return route.continue();
        }
        if (checkId(req)) {
          checks += 1;
          const response = await route.fetch();
          await hold.promise;
          released = true;
          if (late === 'error') return json(route, 503, { error: 'down' });
          if (late === 'network') return route.abort('failed');
          return route.fulfill({ response });
        }
        return route.continue();
      });
      await saveNote(page, 'Anna', 'first');
      await until(() => checks === 1, 'check not started');
      await saveNote(page, 'Anna', 'second');
      await toast(page, 'Оновлено!');
      hold.open();
      await until(() => released, 'late check not released');
      await page.waitForTimeout(500);
      await expectResolved(page);
      assert((await card(page, 'Anna').locator('textarea').inputValue()) === 'second', 'stale note shown');
      assert((await stored('Anna'))?.generalNotes === 'second', 'second not stored');
      assert(
        (await page.locator('text=Не вдалося перевірити стан клієнта').count()) === 0,
        'stale check reported an error',
      );
      assert(patches === 2 && checks === 1, `patches ${patches}, checks ${checks}`);
    });
  }

  await run('R5 failed new save keeps the earlier uncertainty retryable', async () => {
    const hold = gate();
    let patches = 0;
    let checks = 0;
    let allowCheck = false;
    await page.route(API, async (route) => {
      const req = route.request();
      if (req.method() === 'PATCH') {
        patches += 1;
        if (patches === 1) {
          await route.fetch();
          return truncated(route);
        }
        return json(route, 500, { error: 'fail' });
      }
      if (checkId(req)) {
        checks += 1;
        if (allowCheck) return route.continue();
        if (checks === 1) await hold.promise;
        return json(route, 503, { error: 'down' });
      }
      return route.continue();
    });
    await saveNote(page, 'Anna', 'first');
    await until(() => checks === 1, 'check not started');
    await saveNote(page, 'Anna', 'second');
    await toast(page, 'Помилка оновлення');
    hold.open();
    await page.waitForTimeout(500);
    await expectRetryable(page);
    assert((await page.locator('text=Оновлено!').count()) === 0, 'false success');
    const notes = card(page, 'Anna').locator('textarea');
    assert((await notes.inputValue()) === 'second', 'draft lost');
    allowCheck = true;
    await retryButton(page).click();
    await expectResolved(page);
    assert((await notes.inputValue()) === 'second', 'draft lost after check');
    assert(patches === 2, `patches ${patches}`);
  });

  await run('R5 parallel checks of different clients stay independent', async () => {
    const anna = await idOf('Anna');
    const ira = await idOf('Ira');
    const holds = { [anna]: gate(), [ira]: gate() };
    const checks: Record<string, number> = { [anna]: 0, [ira]: 0 };
    await page.route(API, async (route) => {
      const req = route.request();
      if (req.method() === 'PATCH') {
        await route.fetch();
        return truncated(route);
      }
      const id = checkId(req);
      if (id) {
        checks[id] += 1;
        if (checks[id] === 1) {
          await holds[id].promise;
          if (id === anna) return json(route, 503, { error: 'down' });
        }
      }
      return route.continue();
    });
    await saveNote(page, 'Anna', 'anna-first');
    await until(() => checks[anna] === 1, 'Anna check not started');
    await saveNote(page, 'Ira', 'ira-first');
    await until(() => checks[ira] === 1, 'Ira check not started');
    holds[ira].open();
    await toast(page, 'Оновлено!');
    await page.waitForTimeout(300);
    assert((await busyButton(page).count()) === 1, 'Anna check no longer shown as running');
    assert(await busyButton(page).isDisabled(), 'running check button enabled');
    holds[anna].open();
    await toast(page, 'Не вдалося перевірити стан клієнта');
    await expectRetryable(page);
    await retryButton(page).click();
    await expectResolved(page);
    assert(checks[anna] === 2 && checks[ira] === 1, `checks ${JSON.stringify(checks)}`);
    assert((await card(page, 'Anna').locator('textarea').inputValue()) === 'anna-first', 'Anna note lost');
    assert((await card(page, 'Ira').locator('textarea').inputValue()) === 'ira-first', 'Ira note lost');
  });

  await run('R5 a failed check can be retried while another client is checking', async () => {
    const anna = await idOf('Anna');
    const ira = await idOf('Ira');
    const hold = gate();
    const checks: Record<string, number> = { [anna]: 0, [ira]: 0 };
    await page.route(API, async (route) => {
      const req = route.request();
      if (req.method() === 'PATCH') {
        await route.fetch();
        return truncated(route);
      }
      const id = checkId(req);
      if (id) {
        checks[id] += 1;
        if (id === anna && checks[id] === 1) return json(route, 503, { error: 'down' });
        if (id === ira) await hold.promise;
      }
      return route.continue();
    });
    await saveNote(page, 'Ira', 'ira-first');
    await until(() => checks[ira] === 1, 'Ira check not started');
    await saveNote(page, 'Anna', 'anna-first');
    await toast(page, 'Не вдалося перевірити стан клієнта');
    await expectRetryable(page);
    await retryButton(page).click();
    await until(() => checks[anna] === 2, 'Anna retry not sent');
    await toast(page, 'Оновлено!');
    hold.open();
    await expectResolved(page);
    assert(checks[ira] === 1, 'Ira check duplicated');
  });

  for (const kind of ['visit', 'appointment'] as const) {
    for (const persisted of [false, true]) {
      await run(`R5 note check survives a concurrent ${kind} save (note ${persisted ? 'saved' : 'lost'})`, async () => {
        const hold = gate();
        let checks = 0;
        let patches = 0;
        await page.route(API, async (route) => {
          const req = route.request();
          if (req.method() === 'PATCH') {
            patches += 1;
            const body = req.postDataJSON() as Record<string, unknown>;
            if ('generalNotes' in body) {
              if (persisted) await route.fetch();
              return truncated(route);
            }
            return route.continue();
          }
          if (checkId(req)) {
            checks += 1;
            if (checks === 1) {
              const response = await route.fetch();
              await hold.promise;
              return route.fulfill({ response });
            }
          }
          return route.continue();
        });
        const anna = card(page, 'Anna');
        await saveNote(page, 'Anna', 'first');
        await until(() => checks === 1, 'check not started');
        if (kind === 'visit') {
          await anna.getByRole('button', { name: 'Записати візит' }).click();
          await page.fill('input[placeholder="Наприклад: Глибоке бікіні, Пахви"]', 'Ноги');
          await page.getByRole('button', { name: 'Зберегти візит' }).click();
        } else {
          await anna.getByRole('button', { name: 'Запланувати візит' }).click();
          await page.locator('input[type="date"]').last().fill('2027-02-01');
          await page.getByRole('button', { name: 'Зберегти запис' }).click();
        }
        await toast(page, 'Оновлено!');
        hold.open();
        await until(() => checks === 2, 'note uncertainty was dropped');
        if (!persisted) await toast(page, 'Зміни не збереглися');
        await expectResolved(page);
        await page.waitForTimeout(300);
        if (kind === 'visit') {
          assert((await anna.locator('text=Історія процедур (2)').count()) === 1, 'visit overwritten');
        } else {
          assert(
            (await anna.getByRole('button', { name: 'Запланувати візит' }).count()) === 0,
            'appointment overwritten',
          );
        }
        assert((await anna.locator('textarea').inputValue()) === 'first', 'note draft lost');
        assert(patches === 2, `patches ${patches}`);
      });
    }
  }

  await run('R5 uncertain note and uncertain visit are reconciled together', async () => {
    const hold = gate();
    let checks = 0;
    await page.route(API, async (route) => {
      const req = route.request();
      if (req.method() === 'PATCH') {
        const body = req.postDataJSON() as Record<string, unknown>;
        if ('visits' in body) await route.fetch();
        return truncated(route);
      }
      if (checkId(req)) {
        checks += 1;
        if (checks === 1) await hold.promise;
      }
      return route.continue();
    });
    const anna = card(page, 'Anna');
    await saveNote(page, 'Anna', 'first');
    await until(() => checks === 1, 'check not started');
    await anna.getByRole('button', { name: 'Записати візит' }).click();
    await page.fill('input[placeholder="Наприклад: Глибоке бікіні, Пахви"]', 'Ноги');
    await page.getByRole('button', { name: 'Зберегти візит' }).click();
    await until(() => checks === 2, 'second check not started');
    hold.open();
    await toast(page, 'Зміни не збереглися');
    await expectResolved(page);
    assert((await page.locator('text=Оновлено!').count()) === 0, 'false success');
    assert((await anna.locator('textarea').inputValue()) === 'first', 'draft lost');
    assert((await anna.locator('text=Історія процедур (2)').count()) === 1, 'visit lost');
  });

  await run('R5 uncertain note PATCH that returns after a visit save is still checked', async () => {
    const hold = gate();
    let checks = 0;
    let noteHeld = false;
    await page.route(API, async (route) => {
      const req = route.request();
      if (req.method() === 'PATCH') {
        const body = req.postDataJSON() as Record<string, unknown>;
        if ('generalNotes' in body) {
          noteHeld = true;
          await hold.promise;
          return truncated(route);
        }
        return route.continue();
      }
      if (checkId(req)) checks += 1;
      return route.continue();
    });
    const anna = card(page, 'Anna');
    await saveNote(page, 'Anna', 'first');
    await until(() => noteHeld, 'note PATCH not sent');
    await anna.getByRole('button', { name: 'Записати візит' }).click();
    await page.fill('input[placeholder="Наприклад: Глибоке бікіні, Пахви"]', 'Ноги');
    await page.getByRole('button', { name: 'Зберегти візит' }).click();
    await toast(page, 'Оновлено!');
    hold.open();
    await until(() => checks === 1, 'late uncertain note was dropped');
    await toast(page, 'Зміни не збереглися');
    await expectResolved(page);
    assert((await anna.locator('textarea').inputValue()) === 'first', 'draft lost');
    assert((await anna.locator('text=Історія процедур (2)').count()) === 1, 'visit lost');
  });
}

async function main() {
  const replset = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  process.env.MONGODB_URI = replset.getUri();
  await mongoose.connect(replset.getUri());
  const col = mongoose.connection.collection('clients');

  const next = spawn('npx', ['next', 'dev', '--port', PORT], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      MONGODB_URI: replset.getUri(),
      ADMIN_PASSWORD,
      GROQ_API_KEY: '',
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_CHAT_ID: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const browser = await chromium.launch({ headless: true });
  try {
    await waitForNext(next);
    const viewports = [
      { label: 'desktop', viewport: { width: 1280, height: 800 }, isMobile: false },
      { label: 'mobile', viewport: { width: 390, height: 844 }, isMobile: true },
    ].filter((v) => !process.env.VS052B_VIEWPORT || process.env.VS052B_VIEWPORT === v.label);
    for (const { label, viewport, isMobile } of viewports) {
      const context = await browser.newContext({ viewport, isMobile, hasTouch: isMobile });
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      page.setDefaultNavigationTimeout(60_000);
      await page.goto(`${BASE_URL}/admin/login`, { waitUntil: 'networkidle' });
      await page.fill('#admin-password', ADMIN_PASSWORD);
      await page.click('button[type="submit"]');
      await page.waitForTimeout(800);
      await suite(page, col, label);
      await context.close();
    }
    console.log(`${passed}/${passed + failed} passed`);
  } finally {
    await browser.close();
    next.kill('SIGTERM');
    await mongoose.disconnect();
    await replset.stop();
  }
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
