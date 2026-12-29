/**
 * Isolated VS-05.2b R1-R4 regression: real ClientsTab handlers on desktop
 * and mobile 390x844. Playwright Chromium + local Next + MongoMemoryReplSet.
 * Network faults are injected with page.route.
 * Does not use production Mongo, Atlas, Vercel, or real notifications.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { chromium, type Page, type Request, type Route } from 'playwright';

const PORT = process.env.VS052B_R1R4_PORT || '3063';
const BASE_URL = `http://localhost:${PORT}`;
const ADMIN_PASSWORD = 'vs052b-r1r4-admin';
const API = '**/api/clients**';

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

let passed = 0;
let failed = 0;

function clientDoc(i: number, extra: Record<string, unknown> = {}) {
  const updatedAt = new Date(Date.UTC(2026, 5, 1, 12, 0, 0) + i * 1000);
  return {
    name: `Клієнт ${String(i).padStart(2, '0')}`,
    phone: `+38050${String(1000000 + i).slice(-7)}`,
    telegram: '',
    source: 'Сайт',
    visits: [{ date: '10.04.2026', zones: ['Пахви'], notes: '', price: 0 }],
    generalNotes: 'old',
    nextAppointment: '',
    nextAppointmentTime: '',
    nextAppointmentService: '',
    createdAt: updatedAt,
    updatedAt,
    ...extra,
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

async function until(check: () => boolean | Promise<boolean>, message: string, ms = 10_000) {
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

async function cardNames(page: Page) {
  return page.locator('h3.text-lg').evaluateAll((els) =>
    els.map((el) => (el.childNodes[0]?.textContent || '').trim()),
  );
}

function card(page: Page, name: string) {
  return page
    .locator('h3.text-lg')
    .filter({ hasText: new RegExp(`^${name}Сайт$`) })
    .locator('xpath=ancestor::div[contains(@class,"rounded-2xl")][1]');
}

async function openClients(page: Page) {
  await page.goto(`${BASE_URL}/admin`, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'Клієнти', exact: true }).click();
  await until(async () => (await cardNames(page)).length === 30, 'clients did not load', 30_000);
}

async function searchFor(page: Page, value: string) {
  await page.fill('input[type="search"]', value);
  await page.waitForTimeout(500);
  await page.waitForLoadState('networkidle');
  await until(
    async () => (await page.locator('text=Завантаження бази...').count()) === 0,
    'search did not settle',
  );
}

async function loadThirdPage(page: Page) {
  for (const expected of [60, 90]) {
    await page.getByRole('button', { name: 'Завантажити ще' }).click();
    await until(async () => (await cardNames(page)).length === expected, `page ${expected} missing`);
  }
}

async function deleteClient(page: Page, name: string) {
  await card(page, name).locator('button[title="Видалити клієнта"]').click();
  await page.getByRole('button', { name: 'Так, видалити' }).click();
}

function isCheck(req: Request) {
  return req.method() === 'GET' && new URL(req.url()).searchParams.has('id');
}

async function json(route: Route, status: number, body: unknown) {
  await route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
}

async function toast(page: Page, text: string) {
  await page.locator(`text=${text}`).first().waitFor({ timeout: 10_000 });
}

async function settled(page: Page) {
  await page.waitForTimeout(300);
  await until(
    async () => (await page.locator('text=Перевірка...').count()) === 0,
    'check did not settle',
  );
  await page.waitForTimeout(200);
}

async function suite(
  page: Page,
  col: mongoose.mongo.Collection,
  label: string,
) {
  const seed = async () => {
    await col.deleteMany({});
    const docs: Record<string, unknown>[] = [];
    for (let i = 0; i < 100; i += 1) docs.push(clientDoc(i));
    docs.push(
      clientDoc(200, {
        name: 'Anna',
        phone: '+380671110001',
        nextAppointment: '2027-01-10',
        nextAppointmentTime: '11:00',
        nextAppointmentService: 'Пахви',
        updatedAt: new Date('2026-12-20T12:00:00.000Z'),
      }),
      clientDoc(201, {
        name: 'Ira',
        phone: '+380671110002',
        updatedAt: new Date('2026-12-21T12:00:00.000Z'),
      }),
      clientDoc(202, {
        name: 'Handle',
        phone: '@handle987654',
        updatedAt: new Date('2026-12-19T12:00:00.000Z'),
      }),
      clientDoc(203, {
        name: 'Field',
        phone: '+380 (67) 123-45-67',
        telegram: '@field876543',
        updatedAt: new Date('2026-12-18T12:00:00.000Z'),
      }),
    );
    await col.insertMany(docs);
  };

  const stored = (name: string) => col.findOne({ name });

  const run = async (name: string, fn: () => Promise<void>) => {
    try {
      await seed();
      await openClients(page);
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

  await run('R1 DELETE lost before the server restores the client in place', async () => {
    await page.getByRole('button', { name: 'Найближчі записи' }).click();
    await until(async () => (await cardNames(page))[0] === 'Anna', 'upcoming sort missing');
    const before = await cardNames(page);
    await page.route(API, async (route) => {
      if (route.request().method() === 'DELETE') return route.abort('failed');
      return route.continue();
    });
    await deleteClient(page, 'Anna');
    await toast(page, 'Результат видалення невідомий');
    await settled(page);
    const after = await cardNames(page);
    assert(after.join() === before.join(), `order changed: ${after.slice(0, 3).join()}`);
    assert((await page.locator('li', { hasText: 'Anna' }).count()) > 0, 'upcoming lost Anna');
  });

  await run('R1 third-page client returns to its place after a retried check', async () => {
    await loadThirdPage(page);
    const before = await cardNames(page);
    const target = before[75];
    await card(page, target).scrollIntoViewIfNeeded();
    let checks = 0;
    await page.route(API, async (route) => {
      const req = route.request();
      if (req.method() === 'DELETE') return route.abort('failed');
      if (isCheck(req)) {
        checks += 1;
        if (checks === 1) return json(route, 503, { error: 'down' });
      }
      return route.continue();
    });
    await deleteClient(page, target);
    await toast(page, 'Не вдалося перевірити стан клієнта');
    await settled(page);
    assert(!(await cardNames(page)).includes(target), 'pending delete is still hidden');
    await page.getByRole('button', { name: 'Повторити перевірку' }).click();
    await until(async () => (await cardNames(page)).includes(target), 'client not restored');
    assert((await cardNames(page)).join() === before.join(), 'third page order changed');
    assert(
      (await page.getByRole('button', { name: 'Завантажити ще' }).count()) === 1,
      'pagination cursor lost',
    );
  });

  await run('R1 uncertain DELETE on the third page keeps scroll position', async () => {
    await loadThirdPage(page);
    const before = await cardNames(page);
    const target = before[70];
    await card(page, target).scrollIntoViewIfNeeded();
    const hold = gate();
    await page.route(API, async (route) => {
      const req = route.request();
      if (req.method() === 'DELETE') return route.abort('failed');
      if (isCheck(req)) await hold.promise;
      return route.continue();
    });
    await deleteClient(page, target);
    await toast(page, 'Результат видалення невідомий');
    const scrollBefore = await page.evaluate(() => window.scrollY);
    hold.open();
    await until(async () => (await cardNames(page)).includes(target), 'client not restored');
    await settled(page);
    const scrollAfter = await page.evaluate(() => window.scrollY);
    assert((await cardNames(page)).join() === before.join(), 'order changed');
    assert(scrollBefore > 1000, `expected a scrolled page, got ${scrollBefore}`);
    assert(Math.abs(scrollAfter - scrollBefore) < 600, `scroll jumped ${scrollBefore} -> ${scrollAfter}`);
  });

  await run('R1 DELETE lost after the write keeps the client removed', async () => {
    await page.route(API, async (route) => {
      if (route.request().method() === 'DELETE') {
        await route.fetch();
        return route.abort('failed');
      }
      return route.continue();
    });
    await deleteClient(page, 'Anna');
    await toast(page, 'Результат видалення невідомий');
    await settled(page);
    assert((await stored('Anna')) == null, 'server delete missing');
    assert(!(await cardNames(page)).includes('Anna'), 'deleted client came back');
    assert((await page.locator('text=Повторити перевірку').count()) === 0, 'check left pending');
  });

  await run('R1 DELETE 503 rolls back to the original position', async () => {
    const before = await cardNames(page);
    await page.route(API, async (route) => {
      if (route.request().method() === 'DELETE') return json(route, 503, { error: 'down' });
      return route.continue();
    });
    await deleteClient(page, 'Anna');
    await toast(page, 'Помилка при видаленні');
    await page.waitForTimeout(200);
    assert((await cardNames(page)).join() === before.join(), 'rollback changed order');
  });

  await run('R1 search change during DELETE reconciliation keeps the new results', async () => {
    const hold = gate();
    let held = false;
    await page.route(API, async (route) => {
      const req = route.request();
      if (req.method() === 'DELETE') return route.abort('failed');
      if (isCheck(req)) {
        held = true;
        await hold.promise;
      }
      return route.continue();
    });
    await deleteClient(page, 'Anna');
    await until(() => held, 'check not started');
    await page.evaluate(() => {
      const input = document.querySelector<HTMLInputElement>('input[type="search"]')!;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, 'Ira');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await until(async () => (await cardNames(page)).join() === 'Ira', 'Ira search missing');
    hold.open();
    await settled(page);
    assert((await cardNames(page)).join() === 'Ira', 'Anna entered Ira results');
  });

  await run('R1 retried DELETE check after a search change stays out of new results', async () => {
    let checks = 0;
    await page.route(API, async (route) => {
      const req = route.request();
      if (req.method() === 'DELETE') return route.abort('failed');
      if (isCheck(req)) {
        checks += 1;
        if (checks === 1) return json(route, 503, { error: 'down' });
      }
      return route.continue();
    });
    await deleteClient(page, 'Anna');
    await toast(page, 'Не вдалося перевірити стан клієнта');
    await settled(page);
    await searchFor(page, 'Ira');
    await page.getByRole('button', { name: 'Повторити перевірку' }).click();
    await settled(page);
    assert((await cardNames(page)).join() === 'Ira', 'retried check inserted Anna');
  });

  for (const mode of ['patch', 'reconcile'] as const) {
    await run(`R2 newer note draft survives a slow ${mode}`, async () => {
      const hold = gate();
      let held = false;
      await page.route(API, async (route) => {
        const req = route.request();
        if (req.method() === 'PATCH') {
          const response = await route.fetch();
          if (mode === 'reconcile') return route.abort('failed');
          held = true;
          await hold.promise;
          return route.fulfill({ response });
        }
        if (mode === 'reconcile' && isCheck(req)) {
          held = true;
          await hold.promise;
        }
        return route.continue();
      });
      const notes = card(page, 'Ira').locator('textarea');
      await notes.fill('first');
      await notes.blur();
      await until(() => held, 'save not held');
      await notes.fill('second');
      hold.open();
      await toast(page, 'Оновлено!');
      await settled(page);
      assert((await notes.inputValue()) === 'second', `draft is ${await notes.inputValue()}`);
      assert((await stored('Ira'))?.generalNotes === 'first', 'first not stored');
      await page.unrouteAll({ behavior: 'wait' });
      await notes.blur();
      await until(async () => (await stored('Ira'))?.generalNotes === 'second', 'second not saved');
      await page.waitForTimeout(300);
      assert((await notes.inputValue()) === 'second', 'second draft lost');
    });

    for (const kind of ['visit', 'appointment'] as const) {
      await run(`R2 ${kind} ${mode} keeps the note draft`, async () => {
        await page.route(API, async (route) => {
          const req = route.request();
          if (req.method() === 'PATCH') {
            const body = req.postDataJSON() as Record<string, unknown>;
            if ('generalNotes' in body) return json(route, 500, { error: 'fail' });
            if (mode === 'reconcile') {
              await route.fetch();
              return route.abort('failed');
            }
          }
          return route.continue();
        });
        const ira = card(page, 'Ira');
        const notes = ira.locator('textarea');
        await notes.fill('draft');
        await notes.blur();
        await toast(page, 'Помилка оновлення');
        if (kind === 'visit') {
          await ira.getByRole('button', { name: 'Записати візит' }).click();
          await page.fill('input[placeholder="Наприклад: Глибоке бікіні, Пахви"]', 'Ноги');
          await page.getByRole('button', { name: 'Зберегти візит' }).click();
        } else {
          await ira.getByRole('button', { name: 'Запланувати візит' }).click();
          await page.locator('input[type="date"]').last().fill('2027-02-01');
          await page.getByRole('button', { name: 'Зберегти запис' }).click();
        }
        await toast(page, 'Оновлено!');
        await settled(page);
        assert((await notes.inputValue()) === 'draft', `draft is ${await notes.inputValue()}`);
      });
    }
  }

  await run('R3 id-only PATCH response for a cleared note is reconciled', async () => {
    let checks = 0;
    await page.route(API, async (route) => {
      const req = route.request();
      if (req.method() === 'PATCH') {
        const body = req.postDataJSON() as { id: string };
        return json(route, 200, { _id: body.id });
      }
      if (isCheck(req)) checks += 1;
      return route.continue();
    });
    const notes = card(page, 'Ira').locator('textarea');
    await notes.fill('');
    await notes.blur();
    await toast(page, 'Зміни не збереглися');
    assert(checks === 1, `checks ${checks}`);
    assert((await page.locator('text=Оновлено!').count()) === 0, 'false success');
    assert((await notes.inputValue()) === '', 'cleared draft lost');
  });

  await run('R3 incomplete GET keeps the check pending until a full answer', async () => {
    let checks = 0;
    await page.route(API, async (route) => {
      const req = route.request();
      if (req.method() === 'PATCH') {
        const body = req.postDataJSON() as { id: string };
        await route.fetch();
        return json(route, 200, { _id: body.id });
      }
      if (isCheck(req)) {
        checks += 1;
        if (checks === 1) {
          const id = new URL(req.url()).searchParams.get('id');
          return json(route, 200, { client: { _id: id } });
        }
      }
      return route.continue();
    });
    const notes = card(page, 'Ira').locator('textarea');
    await notes.fill('');
    await notes.blur();
    await toast(page, 'Не вдалося перевірити стан клієнта');
    assert((await page.locator('text=Оновлено!').count()) === 0, 'false success');
    await page.getByRole('button', { name: 'Повторити перевірку' }).click();
    await toast(page, 'Оновлено!');
    assert(checks === 2, `checks ${checks}`);
    assert((await notes.inputValue()) === '', 'note not cleared');
  });

  await run('R3 id-only response for a cancelled appointment is reconciled', async () => {
    let checks = 0;
    await page.route(API, async (route) => {
      const req = route.request();
      if (req.method() === 'PATCH') {
        const body = req.postDataJSON() as { id: string };
        return json(route, 200, { _id: body.id });
      }
      if (isCheck(req)) checks += 1;
      return route.continue();
    });
    const anna = card(page, 'Anna');
    await anna.getByRole('button', { name: /🗓/ }).click();
    await page.getByRole('button', { name: 'Скасувати візит' }).click();
    await toast(page, 'Зміни не збереглися');
    assert(checks === 1, `checks ${checks}`);
    assert((await page.locator('text=Оновлено!').count()) === 0, 'false success');
    assert(
      (await anna.getByRole('button', { name: 'Запланувати візит' }).count()) === 0,
      'appointment not rolled back',
    );
  });

  await run('R3 real clear of note and appointment succeeds directly', async () => {
    let checks = 0;
    await page.route(API, async (route) => {
      if (isCheck(route.request())) checks += 1;
      return route.continue();
    });
    const anna = card(page, 'Anna');
    const notes = anna.locator('textarea');
    await notes.fill('');
    await notes.blur();
    await toast(page, 'Оновлено!');
    await anna.getByRole('button', { name: /🗓/ }).click();
    await page.getByRole('button', { name: 'Скасувати візит' }).click();
    await until(async () => (await stored('Anna'))?.nextAppointment === '', 'appointment not cleared');
    await page.waitForTimeout(300);
    assert(checks === 0, `unexpected checks ${checks}`);
    assert((await stored('Anna'))?.generalNotes === '', 'note not cleared');
    assert((await notes.inputValue()) === '', 'note shown again');
  });

  await run('R4 Telegram search covers phone and telegram fields', async () => {
    const expect = async (q: string, names: string) => {
      await searchFor(page, q);
      await until(async () => (await cardNames(page)).join() === names, `q=${q} gave ${(await cardNames(page)).join()}`);
    };
    await expect('@handle987654', 'Handle');
    await expect('@FIELD876543', 'Field');
    await expect('987654', '');
    await expect('876543', '');
    await expect('380671234567', 'Field');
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
