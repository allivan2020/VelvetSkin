/**
 * Isolated VS-05.1b F3 regression: real Reviews carousel handlers.
 * Uses Playwright Chromium against a local Next server.
 * Does not use production Mongo, Atlas, Vercel, or Screen Recording.
 */
import { chromium, type Page } from 'playwright';

const BASE_URL = process.env.VS051B_BASE_URL || 'http://127.0.0.1:3053';

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

let passed = 0;

async function run(name: string, fn: () => Promise<void>) {
  await fn();
  passed += 1;
  console.log(`PASS ${name}`);
}

type HandlerBag = {
  onDragStart?: (event: unknown, info: unknown) => void;
  onDrag?: (event: unknown, info: unknown) => void;
  onDragEnd?: (event: unknown, info: unknown) => void;
  onPointerCancel?: (event: unknown) => void;
  onClick?: (event: unknown) => void;
};

async function waitForCarousel(page: Page) {
  await page.goto(`${BASE_URL}/?f3=${Date.now()}#reviews`, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#reviews .glass h3');
  await page.waitForSelector("#reviews .glass.cursor-grab button");
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(700);
}

async function activeName(page: Page) {
  return page.evaluate(() => {
    const card = [...document.querySelectorAll('#reviews .glass')].find(
      (el) =>
        getComputedStyle(el).opacity === '1' && el.querySelector('h3'),
    );
    return card?.querySelector('h3')?.textContent || '';
  });
}

async function modalOpen(page: Page) {
  return page.evaluate(
    () => !!document.querySelector('[aria-labelledby="full-review-title"]'),
  );
}

async function clickReadFull(page: Page) {
  await page.evaluate(() => {
    const card = [...document.querySelectorAll('#reviews .glass')].find(
      (el) =>
        getComputedStyle(el).opacity === '1' && el.querySelector('h3'),
    );
    const button = [...(card?.querySelectorAll('button') || [])].find((el) =>
      /повністю|полностью|full review/i.test(el.textContent || ''),
    );
    button?.click();
  });
}

async function closeModal(page: Page) {
  const closed = await page.evaluate(() => {
    const dialog = document.querySelector(
      '[aria-labelledby="full-review-title"]',
    );
    const button = dialog?.querySelector('button');
    if (!button) return false;
    (button as HTMLButtonElement).click();
    return true;
  });
  assert(closed, 'full review close button missing');
  await page.waitForTimeout(300);
  if (await modalOpen(page)) {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
  }
}

async function callActiveHandlers(
  page: Page,
  action: 'drag' | 'cancel',
  offsetX: number,
) {
  const found = await page.evaluate(
    ({ action: gesture, offsetX: dx }) => {
      const card = [...document.querySelectorAll('#reviews .glass')].find(
        (el) =>
          getComputedStyle(el).opacity === '1' && el.querySelector('h3'),
      );
      if (!card) return false;
      const fiberKey = Object.keys(card).find((key) =>
        key.startsWith('__reactFiber$'),
      );
      let fiber = fiberKey
        ? (card as unknown as Record<string, { memoizedProps?: HandlerBag; return?: unknown }>)[
            fiberKey
          ]
        : null;
      let props: HandlerBag | null = null;
      while (fiber) {
        if (fiber.memoizedProps?.onDragStart && fiber.memoizedProps?.onDragEnd) {
          props = fiber.memoizedProps;
          break;
        }
        fiber = fiber.return as typeof fiber;
      }
      if (!props?.onDragStart || !props.onDrag || !props.onDragEnd) return false;
      const info = { offset: { x: dx, y: 0 }, point: { x: dx, y: 0 }, delta: { x: dx, y: 0 } };
      props.onDragStart({}, { offset: { x: 0, y: 0 } });
      props.onDrag({}, info);
      if (gesture === 'cancel') {
        props.onPointerCancel?.({});
        return true;
      }
      props.onDragEnd({}, info);
      return true;
    },
    { action, offsetX },
  );
  assert(found, 'active card handlers missing');
}

async function swipeTouch(page: Page, dx: number) {
  const box = await page.locator('#reviews .cursor-grab').boundingBox();
  assert(box, 'active card box missing');
  const startX = box!.x + box!.width / 2;
  const startY = box!.y + box!.height / 2;
  const session = await page.context().newCDPSession(page);
  await session.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: startX, y: startY }],
  });
  await session.send('Input.dispatchTouchEvent', {
    type: 'touchMove',
    touchPoints: [{ x: startX + dx, y: startY }],
  });
  await session.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [],
  });
  await session.detach();
}

async function ensureLongActiveReview(page: Page) {
  for (let i = 0; i < 6; i += 1) {
    const hasRead = await page.evaluate(() => {
      const card = [...document.querySelectorAll('#reviews .glass')].find(
        (el) =>
          getComputedStyle(el).opacity === '1' && el.querySelector('h3'),
      );
      return [...(card?.querySelectorAll('button') || [])].some((el) =>
        /повністю|полностью|full review/i.test(el.textContent || ''),
      );
    });
    if (hasRead) return;
    await page.getByRole('button', { name: /Наступний відгук|Следующий отзыв|Next review/ }).click();
    await page.waitForTimeout(650);
  }
  throw new Error('no long review with read-full button');
}

async function main() {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  const page = await context.newPage();
  // Keep the carousel test independent of analytics, maps and third-party widgets.
  await page.route('**/*', route => new URL(route.request().url()).origin === new URL(BASE_URL).origin
    ? route.continue() : route.abort());

  try {
    await run('left swipe then independent tap opens the full review', async () => {
      await waitForCarousel(page);
      await ensureLongActiveReview(page);
      const before = await activeName(page);
      await callActiveHandlers(page, 'drag', -120);
      await page.waitForTimeout(700);
      const after = await activeName(page);
      assert(after !== before, `left swipe should change card, stayed ${after}`);
      await ensureLongActiveReview(page);
      await clickReadFull(page);
      assert(await modalOpen(page), 'full review should open on first tap after left swipe');
      await closeModal(page);
    });

    await run('right swipe then independent tap opens the full review', async () => {
      await waitForCarousel(page);
      await ensureLongActiveReview(page);
      const before = await activeName(page);
      await callActiveHandlers(page, 'drag', 120);
      await page.waitForTimeout(700);
      const after = await activeName(page);
      assert(after !== before, `right swipe should change card, stayed ${after}`);
      await ensureLongActiveReview(page);
      await clickReadFull(page);
      assert(await modalOpen(page), 'full review should open on first tap after right swipe');
      await closeModal(page);
    });

    await run('25px movement does not switch cards and next tap opens', async () => {
      await waitForCarousel(page);
      await ensureLongActiveReview(page);
      const before = await activeName(page);
      await callActiveHandlers(page, 'drag', -25);
      await page.waitForTimeout(200);
      assert((await activeName(page)) === before, '25px must not switch cards');
      await clickReadFull(page);
      assert(await modalOpen(page), 'first tap after 25px drag should open');
      await closeModal(page);
    });

    await run('drag without a following click still allows the next tap', async () => {
      await waitForCarousel(page);
      await ensureLongActiveReview(page);
      await callActiveHandlers(page, 'drag', -120);
      await page.waitForTimeout(700);
      await ensureLongActiveReview(page);
      await clickReadFull(page);
      assert(await modalOpen(page), 'tap after drag without click should open');
      await closeModal(page);
    });

    await run('synthetic click after drag does not open, next tap does', async () => {
      await waitForCarousel(page);
      await ensureLongActiveReview(page);
      await callActiveHandlers(page, 'drag', -25);
      await clickReadFull(page);
      assert(!(await modalOpen(page)), 'synthetic click right after drag must not open');
      await page.waitForTimeout(80);
      await clickReadFull(page);
      assert(await modalOpen(page), 'next independent tap should open');
      await closeModal(page);
    });

    await run('several swipes in a row still allow opening afterwards', async () => {
      await waitForCarousel(page);
      await ensureLongActiveReview(page);
      for (const dx of [-120, 120, -120]) {
        await callActiveHandlers(page, 'drag', dx);
        await page.waitForTimeout(700);
      }
      await ensureLongActiveReview(page);
      await clickReadFull(page);
      assert(await modalOpen(page), 'tap after several swipes should open');
      await closeModal(page);
    });

    await run('open, close, and reopen the full review', async () => {
      await waitForCarousel(page);
      await ensureLongActiveReview(page);
      await clickReadFull(page);
      assert(await modalOpen(page), 'first open');
      await closeModal(page);
      assert(!(await modalOpen(page)), 'closed');
      await clickReadFull(page);
      assert(await modalOpen(page), 'reopened');
      await closeModal(page);
    });

    await run('pointercancel does not leave the next tap blocked', async () => {
      await waitForCarousel(page);
      await ensureLongActiveReview(page);
      await callActiveHandlers(page, 'cancel', -40);
      await page.waitForTimeout(80);
      await clickReadFull(page);
      assert(await modalOpen(page), 'tap after pointercancel should open');
      await closeModal(page);
    });

    await run('neighbor click, PREV, and NEXT still work after a swipe', async () => {
      await waitForCarousel(page);
      await callActiveHandlers(page, 'drag', -120);
      await page.waitForTimeout(700);
      const afterSwipe = await activeName(page);
      await page.getByRole('button', { name: /Наступний відгук|Следующий отзыв|Next review/ }).click();
      await page.waitForTimeout(650);
      const afterNext = await activeName(page);
      assert(afterNext !== afterSwipe, 'NEXT still works');
      await page.getByRole('button', { name: /Попередній відгук|Предыдущий отзыв|Previous review/ }).click();
      await page.waitForTimeout(650);
      assert((await activeName(page)) === afterSwipe, 'PREV still works');
      const neighborClicked = await page.evaluate(() => {
        const neighbor = [...document.querySelectorAll('#reviews .glass')].find(
          (el) => el.className.includes('cursor-pointer'),
        );
        if (!neighbor) return false;
        (neighbor as HTMLElement).click();
        return true;
      });
      assert(neighborClicked, 'neighbor card missing');
      await page.waitForTimeout(650);
      assert((await activeName(page)) !== afterSwipe, 'neighbor click still works');
    });

    await run('touch swipe does not open the review, next tap does', async () => {
      await waitForCarousel(page);
      await ensureLongActiveReview(page);
      await swipeTouch(page, -140);
      await page.waitForTimeout(700);
      assert(!(await modalOpen(page)), 'touch swipe must not open the review');
      await ensureLongActiveReview(page);
      await clickReadFull(page);
      assert(await modalOpen(page), 'tap after touch swipe should open');
      await closeModal(page);
    });

    console.log(`${passed}/10 passed`);
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
