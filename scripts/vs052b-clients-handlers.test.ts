/**
 * Isolated VS-05.2b F1-F4 regression: real ClientsTab handlers.
 * Playwright Chromium + local Next + MongoMemoryReplSet.
 * Network faults are injected with page.route.
 * Does not use production Mongo, Atlas, Vercel, or real notifications.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { chromium, type Page, type Route } from 'playwright';

const PORT = process.env.VS052B_PORT || '3062';
const BASE_URL = `http://localhost:${PORT}`;
const ADMIN_PASSWORD = 'vs052b-handlers-admin';

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

let passed = 0;

async function run(name: string, fn: () => Promise<void>) {
  await fn();
  passed += 1;
  console.log(`PASS ${name}`);
}

function clientDoc(i: number, extra: Record<string, unknown> = {}) {
  const updatedAt = new Date(Date.UTC(2026, 5, 1, 12, 0, 0) + i * 1000);
  return {
    name: `Клієнт ${String(i).padStart(2, '0')}`,
    phone: `+38050${String(1000000 + i).slice(-7)}`,
    telegram: '',
    source: 'Сайт',
    visits: [{ date: '10.04.2026', zones: ['Пахви'], notes: '', price: 0 }],
    generalNotes: '',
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

async function login(page: Page) {
  await page.goto(`${BASE_URL}/admin/login`, { waitUntil: 'networkidle' });
  await page.fill('#admin-password', ADMIN_PASSWORD);
  await page.click('button[type="submit"]');
  await page.waitForTimeout(800);
  await page.goto(`${BASE_URL}/admin`, { waitUntil: 'networkidle' });
  await page.waitForSelector('text=Заявки', { timeout: 30_000 });
}

async function openClients(page: Page) {
  await page.getByRole('button', { name: 'Клієнти', exact: true }).click();
  await page.waitForSelector('text=База клієнтів', { timeout: 30_000 });
}

async function cardNames(page: Page) {
  return page.locator('h3.text-lg').evaluateAll((els) =>
    els.map((el) => (el.childNodes[0]?.textContent || '').trim()),
  );
}

async function searchFor(page: Page, value: string) {
  await page.fill('input[type="search"]', value);
  await page.waitForTimeout(450);
}

async function main() {
  const replset = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  process.env.MONGODB_URI = replset.getUri();
  await mongoose.connect(replset.getUri());
  const col = mongoose.connection.collection('clients');
  const docs = [];
  for (let i = 0; i < 70; i += 1) {
    docs.push(clientDoc(i));
  }
  docs.push(
    clientDoc(200, {
      name: 'Anna',
      phone: '+380671110001',
      generalNotes: 'anna-notes',
      updatedAt: new Date('2026-12-20T12:00:00.000Z'),
    }),
    clientDoc(201, {
      name: 'Ira',
      phone: '+380671110002',
      generalNotes: 'ira-notes',
      updatedAt: new Date('2026-12-21T12:00:00.000Z'),
    }),
    clientDoc(202, {
      name: 'Формат телефону',
      phone: '+380 (67) 123-45-67',
      updatedAt: new Date('2026-12-19T12:00:00.000Z'),
    }),
  );
  for (let i = 0; i < 6; i += 1) {
    docs.push(
      clientDoc(300 + i, {
        name: `Запис ${i + 1}`,
        nextAppointment: `2026-12-${String(10 + i).padStart(2, '0')}`,
        nextAppointmentTime: '11:00',
        nextAppointmentService: 'Пахви',
        updatedAt: new Date(`2026-11-0${i + 1}T12:00:00.000Z`),
      }),
    );
  }
  await col.insertMany(docs);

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
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await login(page);
    await openClients(page);
    await page.waitForSelector('text=Anna');

    await run('F1 truncated PATCH does not report success without reconciliation', async () => {
      let patchCalls = 0;
      await page.route('**/api/clients**', async (route: Route) => {
        const req = route.request();
        if (req.method() === 'PATCH') {
          patchCalls += 1;
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: '{"_id":',
          });
          return;
        }
        await route.continue();
      });
      const anna = page.locator('h3', { hasText: 'Anna' }).locator('xpath=ancestor::div[contains(@class,"rounded-2xl")][1]');
      const notes = anna.locator('textarea');
      await notes.fill('нові нотатки anna');
      await notes.blur();
      await page.waitForSelector('text=Результат збереження невідомий', {
        timeout: 10_000,
      });
      assert(patchCalls === 1, `PATCH called ${patchCalls} times`);
      await page.waitForTimeout(500);
      const toastSuccess = await page.locator('text=Оновлено!').count();
      const stored = await col.findOne({ name: 'Anna' });
      if (stored?.generalNotes === 'нові нотатки anna') {
        await page.waitForSelector('text=Оновлено!', { timeout: 10_000 });
      } else {
        assert(toastSuccess === 0, 'truncated PATCH toasted success');
        assert(
          (await notes.inputValue()) === 'нові нотатки anna',
          'typed notes kept after uncertain save',
        );
      }
      await page.unroute('**/api/clients**');
    });

    await run('F1 failed PATCH keeps third page and typed notes', async () => {
      await page.reload({ waitUntil: 'networkidle' });
      await openClients(page);
      await page.getByRole('button', { name: 'Завантажити ще' }).click();
      await page.waitForTimeout(400);
      await page.getByRole('button', { name: 'Завантажити ще' }).click();
      await page.waitForSelector('text=Клієнт 10', { timeout: 10_000 }).catch(() => undefined);
      const namesBefore = await cardNames(page);
      assert(namesBefore.length > 30, `expected third page, got ${namesBefore.length}`);
      await page.route('**/api/clients**', async (route: Route) => {
        if (route.request().method() === 'PATCH') {
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: '{"error":"fail"}',
          });
          return;
        }
        await route.continue();
      });
      const targetName = namesBefore[namesBefore.length - 1];
      const card = page
        .locator('h3', { hasText: targetName })
        .locator('xpath=ancestor::div[contains(@class,"rounded-2xl")][1]');
      const notes = card.locator('textarea');
      await notes.fill('чернетка третьої сторінки');
      await notes.blur();
      await page.waitForSelector('text=Помилка оновлення', { timeout: 10_000 });
      const namesAfter = await cardNames(page);
      assert(namesAfter.length === namesBefore.length, 'third page was reset');
      assert(
        (await notes.inputValue()) === 'чернетка третьої сторінки',
        'draft lost after failed PATCH',
      );
      await page.unroute('**/api/clients**');
    });

    await run('F2 failed search hides previous results and offers retry', async () => {
      await page.reload({ waitUntil: 'networkidle' });
      await openClients(page);
      await page.waitForSelector('text=Anna');
      await page.route('**/api/clients**', async (route: Route) => {
        const url = new URL(route.request().url());
        if (url.searchParams.get('q') === 'Ira') {
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: '{"error":"unavailable"}',
          });
          return;
        }
        await route.continue();
      });
      await searchFor(page, 'Ira');
      await page.waitForSelector('text=Помилка завантаження бази', { timeout: 10_000 });
      const names = await cardNames(page);
      assert(!names.includes('Anna'), 'stale Anna remained after failed Ira search');
      assert(
        (await page.getByRole('button', { name: 'Повторити завантаження' }).count()) > 0,
        'retry missing after failed search',
      );
      await page.unroute('**/api/clients**');
    });

    await run('F2 late Anna reconciliation does not enter Ira results', async () => {
      await page.reload({ waitUntil: 'networkidle' });
      await openClients(page);
      await page.waitForSelector('text=Anna');
      const heldAnnaCheck: { route: Route | null } = { route: null };
      const anna = await col.findOne({ name: 'Anna' });
      assert(anna, 'Anna missing');
      await page.route('**/api/clients**', async (route: Route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (req.method() === 'PATCH') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: '{}',
          });
          return;
        }
        if (req.method() === 'GET' && url.searchParams.get('id') === String(anna!._id)) {
          heldAnnaCheck.route = route;
          return;
        }
        await route.continue();
      });
      const annaCard = page
        .locator('h3', { hasText: 'Anna' })
        .locator('xpath=ancestor::div[contains(@class,"rounded-2xl")][1]');
      await annaCard.locator('textarea').fill('anna-late');
      await annaCard.locator('textarea').blur();
      await page.waitForSelector('text=Результат збереження невідомий', {
        timeout: 10_000,
      });
      await searchFor(page, 'Ira');
      await page.waitForSelector('h3:has-text("Ira")', { timeout: 10_000 });
      if (!heldAnnaCheck.route) throw new Error('Anna state check was not held');
      await heldAnnaCheck.route.continue();
      await page.waitForTimeout(800);
      const names = await cardNames(page);
      assert(names.includes('Ira'), 'Ira missing');
      assert(!names.includes('Anna'), 'late Anna check entered Ira results');
      await page.unroute('**/api/clients**');
    });

    await run('F3 deleting an upcoming client promotes the next one', async () => {
      await page.reload({ waitUntil: 'networkidle' });
      await openClients(page);
      await page.getByRole('button', { name: 'Найближчі записи' }).click();
      await page.waitForSelector('text=Найближчі');
      await page.waitForSelector('text=Запис 1');
      const upcoming = page.locator('text=Найближчі').locator('xpath=ancestor::div[1]');
      assert((await upcoming.locator('text=Запис 1').count()) > 0, 'first upcoming missing');
      assert((await upcoming.locator('text=Запис 6').count()) === 0, 'sixth already shown');
      const firstCard = page
        .locator('h3', { hasText: 'Запис 1' })
        .locator('xpath=ancestor::div[contains(@class,"rounded-2xl")][1]');
      await firstCard.locator('button[title="Видалити клієнта"]').click();
      await page.getByRole('button', { name: 'Так, видалити' }).click();
      await page.waitForSelector('text=Клієнта видалено', { timeout: 10_000 });
      await page.waitForTimeout(600);
      assert((await page.locator('h3', { hasText: 'Запис 1' }).count()) === 0, 'deleted card remains');
      assert(
        (await upcoming.locator('text=Запис 6').count()) > 0,
        'next upcoming client did not fill the gap',
      );
    });

    await run('F1 failed visit and appointment PATCH roll back visible state', async () => {
      await page.reload({ waitUntil: 'networkidle' });
      await openClients(page);
      await searchFor(page, 'Ira');
      await page.waitForSelector('h3:has-text("Ira")');
      await page.route('**/api/clients**', async (route: Route) => {
        if (route.request().method() === 'PATCH') {
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: '{"error":"fail"}',
          });
          return;
        }
        await route.continue();
      });
      const iraCard = page
        .locator('h3', { hasText: 'Ira' })
        .locator('xpath=ancestor::div[contains(@class,"rounded-2xl")][1]');
      await iraCard.getByRole('button', { name: 'Записати візит' }).click();
      await page.fill('input[placeholder="Наприклад: Глибоке бікіні, Пахви"]', 'Пахви');
      await page.getByRole('button', { name: 'Зберегти візит' }).click();
      await page.waitForSelector('text=Помилка оновлення', { timeout: 10_000 });
      assert(
        (await iraCard.locator('text=Історія процедур (1)').count()) > 0,
        'failed visit PATCH kept optimistic visit',
      );
      await iraCard.getByRole('button', { name: 'Запланувати візит' }).click();
      await page.locator('input[type="date"]').last().fill('2026-12-30');
      await page.getByRole('button', { name: 'Зберегти запис' }).click();
      await iraCard.getByRole('button', { name: 'Запланувати візит' }).waitFor({
        timeout: 10_000,
      });
      assert(
        (await iraCard.getByRole('button', { name: 'Запланувати візит' }).count()) > 0,
        'failed appointment PATCH kept optimistic slot',
      );
      await page.unroute('**/api/clients**');
    });

    await run('F2 sort change, search clear and rapid input keep current results', async () => {
      await page.reload({ waitUntil: 'networkidle' });
      await openClients(page);
      await page.fill('input[type="search"]', 'An');
      await page.waitForTimeout(80);
      await page.fill('input[type="search"]', 'Ira');
      await page.waitForTimeout(450);
      await page.waitForSelector('h3:has-text("Ira")', { timeout: 10_000 });
      let names = await cardNames(page);
      assert(names.includes('Ira') && !names.includes('Anna'), 'rapid input showed stale Anna');
      await page.getByRole('button', { name: 'Найближчі записи' }).click();
      await page.waitForTimeout(500);
      await page.fill('input[type="search"]', '');
      await page.waitForTimeout(450);
      await page.waitForSelector('text=База клієнтів', { timeout: 10_000 });
      names = await cardNames(page);
      assert(names.length > 0, 'cleared search lost clients');
    });

    await run('F4 browser search finds formatted phone by digits', async () => {
      await searchFor(page, '380671234567');
      await page.waitForSelector('text=Формат телефону', { timeout: 10_000 });
      const names = await cardNames(page);
      assert(names.includes('Формат телефону'), 'formatted phone not found in UI');
    });

    console.log(`${passed}/${passed} passed`);
  } finally {
    await browser.close();
    next.kill('SIGTERM');
    await mongoose.disconnect();
    await replset.stop();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
