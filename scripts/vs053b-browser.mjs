/**
 * VS-05.3b carousel check: reviews with an array in createdAt stay reachable
 * in both directions. Needs a production build. Uses an isolated database.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { chromium } from 'playwright';

const port = process.env.VS053B_PORT || '3054';
const url = `http://localhost:${port}`;
const rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
const uri = rs.getUri('vs053b-browser');
const server = spawn('node', ['node_modules/next/dist/bin/next', 'start', '-H', 'localhost', '-p', port], {
  stdio: 'inherit',
  env: { ...process.env, MONGODB_URI: uri, ADMIN_PASSWORD: 'isolated-local-only', TELEGRAM_BOT_TOKEN: '', TELEGRAM_CHAT_ID: '', GROQ_API_KEY: 'dummy' },
});

const day = (i) => new Date(Date.UTC(2026, 5, i + 1));
const doc = (name, createdAt, isApproved = true) => ({
  _id: new mongoose.Types.ObjectId(), name, text: `Відгук ${name}`, createdAt, source: 'Сайт', isApproved,
});

let browser;
try {
  await mongoose.connect(uri);
  const col = mongoose.connection.collection('reviews');
  for (let i = 0; ; i++) {
    if (await fetch(`${url}/api/reviews`).then((r) => r.ok, () => false)) break;
    if (i > 60) throw new Error('server did not start');
    await delay(500);
  }
  mkdirSync('shots', { recursive: true });
  browser = await chromium.launch();

  const seed = async (scalars, arrays) => {
    await col.deleteMany({});
    const dated = Array.from({ length: scalars }, (_, i) => doc(`Дата ${i}`, day(i)));
    const listed = Array.from({ length: arrays }, (_, i) => doc(`Масив ${i}`, i % 2 ? [day(0), day(20)] : [day(5)]));
    await col.insertMany([...dated, ...listed, doc('Прихований', [day(1)], false)]);
    return [...dated.reverse(), ...listed.reverse()].map((d) => d.name);
  };

  const open = async (viewport) => {
    const page = await browser.newPage({ viewport });
    await page.route('**/*', (r) => (r.request().url().startsWith(`${url}/`) ? r.continue() : r.abort()));
    let reverse = null;
    page.on('response', (r) => {
      if (!reverse && r.url().includes('/api/reviews?') && r.url().includes('reverse=1')) reverse = r;
    });
    await page.goto(`${url}/#reviews`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#reviews .glass h3');
    // The reverse prefetch starts once the hydrated carousel is in view.
    for (let i = 0; !reverse && i < 60; i++) {
      await page.evaluate(() => document.querySelector('#reviews .glass')?.parentElement.scrollIntoView({ block: 'center', behavior: 'instant' }));
      await page.waitForTimeout(500);
    }
    assert.equal(reverse?.status(), 200, 'reverse prefetch');
    const at = async (name) => {
      try {
        await page.waitForFunction((n) => document.querySelector('#reviews .glass.cursor-grab h3')?.textContent === n, name, { timeout: 8000 });
      } catch {
        const shown = await page.locator('#reviews .glass.cursor-grab h3').allTextContents();
        assert.fail(`expected "${name}", carousel shows "${shown.join(', ')}"`);
      }
    };
    const next = () => page.getByRole('button', { name: /Наступний відгук|Next review|Следующий отзыв/ }).click();
    const prev = () => page.getByRole('button', { name: /Попередній відгук|Previous review|Предыдущий отзыв/ }).click();
    return { page, at, next, prev };
  };

  const desktop = { width: 1440, height: 900 };
  const mobile = { width: 390, height: 844 };
  for (const [indexed, viewport, scalars, arrays] of [[false, desktop, 24, 4], [true, mobile, 16, 12]]) {
    if (indexed) {
      await col.createIndex({ createdAt: -1, _id: -1 });
      await col.createIndex({ isApproved: 1, createdAt: -1, _id: -1 });
    }
    const order = await seed(scalars, arrays);
    const n = order.length;
    const tag = `${indexed ? 'indexed' : 'unindexed'} ${scalars}+${arrays}`;

    let c = await open(viewport);
    await c.at(order[0]);
    await c.prev();
    await c.at(order[n - 1]);
    assert.equal((await c.page.locator('#reviews .glass.cursor-grab h3 + span').textContent()).trim(), '');
    await c.page.waitForTimeout(800);
    await c.page.screenshot({ path: `shots/vs053b-${viewport.width}.png` });
    for (let i = 2; i <= n; i++) { await c.prev(); await c.at(order[n - i]); }
    console.log(`PASS ${tag}: full backward loop`);
    await c.page.close();

    c = await open(viewport);
    await c.at(order[0]);
    for (let i = 1; i <= n; i++) { await c.next(); await c.at(order[i % n]); }
    console.log(`PASS ${tag}: full forward loop`);
    await c.page.close();

    c = await open(viewport);
    await c.at(order[0]);
    const back = arrays + 2;
    for (let i = 1; i <= back; i++) { await c.prev(); await c.at(order[n - i]); }
    for (let i = back - 1; i >= 0; i--) { await c.next(); await c.at(order[(n - i) % n]); }
    for (let i = 1; i <= n; i++) { await c.next(); await c.at(order[i % n]); }
    console.log(`PASS ${tag}: backward then forward meet without gaps`);
    await c.page.close();
  }
  console.log('PASS vs053b carousel');
} finally {
  await browser?.close();
  server.kill();
  await mongoose.disconnect();
  await rs.stop();
}
