/**
 * Isolated VS-04.2 regression: public review validation, Turnstile, idempotency.
 * MongoMemoryReplSet + TCP proxy. No production Mongo, Atlas, or real notifications.
 */
import { randomUUID } from 'crypto';
import net from 'net';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';

const PROXY_PORT = 27281;

type TelegramMode = 'ok' | '500';

let telegramMode: TelegramMode = 'ok';
const telegramCalls: { text: string }[] = [];
const usedCaptchaTokens = new Set<string>();
let turnstileAlwaysOk = false;
let turnstileMode: 'ok' | 'throw' | 'timeout' | 'bad-json' | 'http-500' | 'fail' =
  'ok';

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function installFetchMock() {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);

    if (url.includes('challenges.cloudflare.com/turnstile')) {
      if (turnstileMode === 'throw') {
        throw new TypeError('fetch failed');
      }
      if (turnstileMode === 'timeout') {
        return await new Promise<Response>((_, reject) => {
          const abort = () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          };
          if (init?.signal?.aborted) {
            abort();
            return;
          }
          init?.signal?.addEventListener('abort', abort, { once: true });
        });
      }
      if (turnstileMode === 'bad-json') {
        return new Response('not-json', { status: 200 });
      }
      if (turnstileMode === 'http-500') {
        return jsonResponse(500, { success: false });
      }
      if (turnstileMode === 'fail') {
        return jsonResponse(200, { success: false });
      }
      const params = new URLSearchParams(String(init?.body || ''));
      const token = params.get('response') || '';
      if (turnstileAlwaysOk) {
        return jsonResponse(200, { success: true });
      }
      if (!token || usedCaptchaTokens.has(token)) {
        return jsonResponse(200, { success: false });
      }
      usedCaptchaTokens.add(token);
      return jsonResponse(200, { success: true });
    }

    if (url.includes('api.telegram.org')) {
      const body = JSON.parse(String(init?.body || '{}')) as { text?: string };
      telegramCalls.push({ text: body.text || '' });
      if (telegramMode === '500') {
        return jsonResponse(500, {
          ok: false,
          error_code: 500,
          description: 'Internal Server Error',
        });
      }
      return jsonResponse(200, {
        ok: true,
        result: { message_id: telegramCalls.length },
      });
    }

    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;
}

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  message: string,
) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return;
    await sleep(40);
  }
  throw new Error(message);
}

class TcpProxy {
  private server: net.Server | null = null;
  private sockets = new Set<net.Socket>();
  private held: Array<{ client: net.Socket; chunk: Buffer }> = [];
  targetPort = 0;
  pauseResponses = false;
  dropCommitResponses = false;

  start() {
    return new Promise<void>((resolve, reject) => {
      this.server = net.createServer((client) => {
        if (!this.targetPort) {
          client.destroy();
          return;
        }
        const upstream = net.connect(this.targetPort, '127.0.0.1');
        this.sockets.add(client);
        this.sockets.add(upstream);
        let dropThisResponse = false;
        client.on('data', (chunk) => {
          const text = chunk.toString('latin1');
          dropThisResponse =
            this.dropCommitResponses && text.includes('commitTransaction');
          if (dropThisResponse) this.dropCommitResponses = false;
          if (!upstream.destroyed) upstream.write(chunk);
          if (dropThisResponse) {
            setTimeout(() => {
              client.destroy();
              upstream.destroy();
            }, 30);
          }
        });
        upstream.on('data', (chunk) => {
          if (dropThisResponse) return;
          if (this.pauseResponses) {
            this.held.push({ client, chunk: Buffer.from(chunk) });
            return;
          }
          if (!client.destroyed) client.write(chunk);
        });
        const close = () => {
          client.destroy();
          upstream.destroy();
          this.sockets.delete(client);
          this.sockets.delete(upstream);
        };
        client.on('error', close);
        upstream.on('error', close);
        client.on('close', close);
        upstream.on('close', close);
      });
      this.server.once('error', reject);
      this.server.listen(PROXY_PORT, '127.0.0.1', () => resolve());
    });
  }

  dropSockets() {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    this.held = [];
  }

  resumeResponses() {
    this.pauseResponses = false;
    this.dropCommitResponses = false;
    for (const item of this.held) {
      if (!item.client.destroyed) item.client.write(item.chunk);
    }
    this.held = [];
  }

  stop() {
    return new Promise<void>((resolve) => {
      this.dropSockets();
      this.server?.close(() => resolve());
      this.server = null;
    });
  }
}

type ReviewBody = {
  name?: string;
  text?: string;
  captcha?: string;
  idempotencyKey?: string;
  isApproved?: boolean;
  source?: string;
};

function reviewRequest(ip: string, body: ReviewBody) {
  return new Request('http://localhost/api/reviews', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-forwarded-for': ip,
    },
    body: JSON.stringify(body),
  });
}

function reviewBody(overrides: ReviewBody = {}): ReviewBody {
  return {
    name: 'Olena Review',
    text: 'Дуже сподобалась процедура',
    captcha: `tok-${randomUUID()}`,
    idempotencyKey: randomUUID(),
    ...overrides,
  };
}

async function readJson(res: Response) {
  return (await res.json()) as {
    success?: boolean;
    id?: string;
    replayed?: boolean;
    error?: string;
    code?: string;
  };
}

async function main() {
  installFetchMock();
  process.env.TELEGRAM_BOT_TOKEN = 'test-token';
  process.env.TELEGRAM_CHAT_ID = '1000';
  process.env.TURNSTILE_SECRET_KEY = 'test-turnstile';
  process.env.TURNSTILE_TIMEOUT_MS = '40';
  process.env.TELEGRAM_TIMEOUT_MS = '40';

  const replset = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  const proxy = new TcpProxy();
  await proxy.start();
  proxy.targetPort = Number(
    new URL(replset.getUri().replace('mongodb://', 'http://')).port,
  );
  process.env.MONGODB_URI =
    `mongodb://127.0.0.1:${PROXY_PORT}/velvet?directConnection=true`;

  const connectToDatabase = (await import('../src/lib/mongodb')).default;
  const { GET: reviewsGET, POST: reviewsPOST } = await import(
    '../src/app/api/reviews/route'
  );
  const { GET: adminReviewsGET, PATCH: adminReviewsPATCH, DELETE: adminReviewsDELETE } =
    await import('../src/app/api/admin/reviews/route');
  const { GET: healthGET } = await import('../src/app/api/health/route');
  const { createReviewTestHooks } = await import('../src/lib/create-review');
  const {
    canCloseReviewModal,
    canSubmitReview,
    captchalessRetryAllowed,
    fingerprintReviewPayload,
    keepSubmitErrorAfterCaptchaRefresh,
    nextCaptchaErrorAfterTurnstileEvent,
    reviewModalCloseAction,
    reviewSubmitOutcome,
    shouldAllowCaptchalessRetry,
    shouldApplyReviewCloseTimer,
  } = await import('../src/lib/review-submit-key');
  const { STALE_PENDING_MS } = await import('../src/lib/review-idempotency');
  const { LEAD_READ_BUDGET_MS } = await import('../src/lib/mongo-abort');
  const Review = (await import('../src/models/Review')).default;
  const ReviewIdempotency = (await import('../src/models/ReviewIdempotency'))
    .default;

  const results: { name: string; ok: boolean; detail?: string }[] = [];
  async function run(name: string, fn: () => Promise<void>) {
    try {
      await fn();
      results.push({ name, ok: true });
      console.log(`PASS ${name}`);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      results.push({ name, ok: false, detail });
      console.error(`FAIL ${name}: ${detail}`);
    }
  }

  await connectToDatabase();
  const warm = await healthGET();
  assert(warm.status === 200, 'warmup health');

  async function restoreProxy() {
    proxy.resumeResponses();
    proxy.dropSockets();
    await waitUntil(
      async () => {
        try {
          return (await healthGET()).status === 200;
        } catch {
          return false;
        }
      },
      10_000,
      'proxy restore did not recover health',
    );
  }

  await run('valid review is saved unpublished and returns an id', async () => {
    const body = reviewBody();
    const beforeTg = telegramCalls.length;
    const response = await reviewsPOST(reviewRequest('10.6.2.1', body));
    const data = await readJson(response);
    assert(response.status === 201 && data.success && data.id, 'valid review');
    const stored = await Review.findById(data.id).lean();
    assert(stored?.isApproved === false, 'public review published');
    assert(stored?.source === 'Сайт', 'public review source');
    const publicList = (await (await reviewsGET()).json()) as Array<{ _id: string }>;
    assert(
      !publicList.some((item) => String(item._id) === data.id),
      'unapproved review leaked to public GET',
    );
    assert(telegramCalls.length === beforeTg + 1, 'telegram not sent once');
    assert(
      telegramCalls[beforeTg]?.text.includes('Дуже сподобалась'),
      'telegram missing review text',
    );
  });

  await run('short text, long text, and whitespace text are rejected', async () => {
    const short = await reviewsPOST(
      reviewRequest('10.6.2.2', reviewBody({ text: 'ok' })),
    );
    const spaces = await reviewsPOST(
      reviewRequest('10.6.2.3', reviewBody({ text: '   ' })),
    );
    const long = await reviewsPOST(
      reviewRequest('10.6.2.4', reviewBody({ text: 'я'.repeat(2001) })),
    );
    assert(short.status === 400, `short status ${short.status}`);
    assert(spaces.status === 400, `spaces status ${spaces.status}`);
    assert(long.status === 400, `long status ${long.status}`);
  });

  await run('invalid and expired captcha are rejected', async () => {
    turnstileMode = 'fail';
    const invalid = await reviewsPOST(reviewRequest('10.6.2.5', reviewBody()));
    turnstileMode = 'ok';
    const token = `tok-${randomUUID()}`;
    turnstileAlwaysOk = false;
    const first = await reviewsPOST(
      reviewRequest('10.6.2.6', reviewBody({ captcha: token })),
    );
    const reused = await reviewsPOST(
      reviewRequest(
        '10.6.2.7',
        reviewBody({ captcha: token, idempotencyKey: randomUUID() }),
      ),
    );
    assert(invalid.status === 403, `invalid captcha ${invalid.status}`);
    assert(first.status === 201, `first captcha use ${first.status}`);
    assert(reused.status === 403, `reused captcha ${reused.status}`);
  });

  await run('Turnstile outage is rejected without a review', async () => {
    const before = await Review.countDocuments();
    turnstileMode = 'throw';
    const thrown = await reviewsPOST(reviewRequest('10.6.2.8', reviewBody()));
    turnstileMode = 'timeout';
    const timed = await reviewsPOST(reviewRequest('10.6.2.9', reviewBody()));
    turnstileMode = 'http-500';
    const http = await reviewsPOST(reviewRequest('10.6.2.10', reviewBody()));
    turnstileMode = 'ok';
    assert(thrown.status === 403, `turnstile throw ${thrown.status}`);
    assert(timed.status === 403, `turnstile timeout ${timed.status}`);
    assert(http.status === 403, `turnstile http ${http.status}`);
    assert((await Review.countDocuments()) === before, 'turnstile outage created a review');
  });

  await run('double submit with the same key creates one review', async () => {
    turnstileAlwaysOk = true;
    const body = reviewBody();
    const first = await readJson(await reviewsPOST(reviewRequest('10.6.2.11', body)));
    const second = await reviewsPOST(reviewRequest('10.6.2.12', body));
    const secondBody = await readJson(second);
    assert(first.id, 'first double submit id');
    assert(second.status === 200 && secondBody.id === first.id, 'double submit replay');
    assert((await Review.countDocuments({ idempotencyKey: body.idempotencyKey })) === 1, 'double submit duplicate');
    turnstileAlwaysOk = false;
  });

  await run('parallel requests with one key create one review', async () => {
    turnstileAlwaysOk = true;
    const body = reviewBody();
    const beforeTg = telegramCalls.length;
    const responses = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        reviewsPOST(reviewRequest(`10.6.2.${20 + index}`, body)),
      ),
    );
    const bodies = await Promise.all(responses.map((response) => readJson(response)));
    const ids = new Set(bodies.map((item) => item.id).filter(Boolean));
    assert(ids.size === 1, `parallel ids ${[...ids].join(',')}`);
    assert((await Review.countDocuments({ idempotencyKey: body.idempotencyKey })) === 1, 'parallel duplicate');
    assert(telegramCalls.length === beforeTg + 1, 'parallel telegram duplicate');
    turnstileAlwaysOk = false;
  });

  await run('same key with different data returns 409', async () => {
    turnstileAlwaysOk = true;
    const body = reviewBody();
    const first = await readJson(await reviewsPOST(reviewRequest('10.6.2.30', body)));
    const conflict = await reviewsPOST(
      reviewRequest('10.6.2.31', { ...body, text: 'Інший текст відгуку' }),
    );
    assert(first.id, 'conflict precondition');
    assert(conflict.status === 409, `conflict status ${conflict.status}`);
    assert((await Review.countDocuments({ idempotencyKey: body.idempotencyKey })) === 1, 'conflict created a second review');
    turnstileAlwaysOk = false;
  });

  await run('different intentional reviews from one visitor are both saved', async () => {
    const first = await readJson(
      await reviewsPOST(reviewRequest('10.6.2.32', reviewBody({ text: 'Перший відгук відвідувача' }))),
    );
    const second = await readJson(
      await reviewsPOST(reviewRequest('10.6.2.32', reviewBody({ text: 'Другий відгук відвідувача' }))),
    );
    assert(first.id && second.id && first.id !== second.id, 'same visitor reviews collapsed');
  });

  await run('lost response after save replays the original review', async () => {
    turnstileAlwaysOk = true;
    const body = reviewBody();
    const first = await readJson(await reviewsPOST(reviewRequest('10.6.2.33', body)));
    const beforeTg = telegramCalls.length;
    const replay = await readJson(await reviewsPOST(reviewRequest('10.6.2.34', body)));
    assert(first.id && replay.id === first.id && replay.replayed, 'lost response replay');
    assert((await Review.countDocuments({ idempotencyKey: body.idempotencyKey })) === 1, 'lost response duplicate');
    assert(telegramCalls.length === beforeTg, 'lost response resent telegram');
    turnstileAlwaysOk = false;
  });

  await run('lost commitTransaction response replays one review', async () => {
    turnstileAlwaysOk = true;
    const body = reviewBody();
    const beforeTg = telegramCalls.length;
    proxy.dropCommitResponses = true;
    const first = await reviewsPOST(reviewRequest('10.6.2.35', body));
    proxy.dropCommitResponses = false;
    const firstBody = await readJson(first);
    await restoreProxy();
    const replay = await reviewsPOST(reviewRequest('10.6.2.36', body));
    const replayBody = await readJson(replay);
    const reviewId = firstBody.id || replayBody.id;
    assert(reviewId, `commit loss first=${first.status} replay=${replay.status}`);
    assert(replay.status === 200 && replayBody.id === reviewId, 'commit loss replay');
    assert((await Review.countDocuments({ idempotencyKey: body.idempotencyKey })) === 1, 'commit loss duplicate');
    assert(telegramCalls.length - beforeTg === 1, 'commit loss telegram count');
    turnstileAlwaysOk = false;
  });

  await run('stale pending claim can be taken over once', async () => {
    turnstileAlwaysOk = true;
    const body = reviewBody();
    const staleKey = body.idempotencyKey;
    if (!staleKey) throw new Error('stale takeover key');
    await mongoose.connection.collection(ReviewIdempotency.collection.name).insertOne({
      _id: staleKey,
      payloadHash: (await import('../src/lib/review-idempotency')).hashReviewPayload({
        name: body.name || '',
        text: body.text || '',
      }),
      claimId: randomUUID(),
      status: 'pending',
      reviewId: null,
      createdAt: new Date(Date.now() - STALE_PENDING_MS - 50),
      updatedAt: new Date(Date.now() - STALE_PENDING_MS - 50),
    } as never);
    const takeover = await readJson(
      await reviewsPOST(reviewRequest('10.6.2.37', body)),
    );
    assert(takeover.id, 'stale takeover failed');
    assert((await Review.countDocuments({ idempotencyKey: body.idempotencyKey })) === 1, 'stale takeover duplicate');
    turnstileAlwaysOk = false;
  });

  await run('MongoDB unavailability returns 503 without a review', async () => {
    const before = await Review.countDocuments();
    proxy.pauseResponses = true;
    const started = Date.now();
    const response = await reviewsPOST(reviewRequest('10.6.2.38', reviewBody()));
    const elapsed = Date.now() - started;
    await restoreProxy();
    assert(response.status === 503, `mongo down status ${response.status}`);
    assert(elapsed < LEAD_READ_BUDGET_MS + 2500, `mongo down slow ${elapsed}ms`);
    assert((await Review.countDocuments()) === before, 'mongo down created a review');
  });

  await run('hung MongoDB read returns 503 without a review', async () => {
    const before = await Review.countDocuments();
    proxy.pauseResponses = true;
    const started = Date.now();
    const response = await reviewsPOST(reviewRequest('10.6.2.39', reviewBody()));
    const elapsed = Date.now() - started;
    await restoreProxy();
    assert(response.status === 503, `hung read status ${response.status}`);
    assert(elapsed < LEAD_READ_BUDGET_MS + 2500, `hung read slow ${elapsed}ms`);
    assert((await Review.countDocuments()) === before, 'hung read created a review');
  });

  await run('Telegram failure still returns the saved review', async () => {
    telegramMode = '500';
    const body = reviewBody({ text: 'Відгук при відмові Telegram' });
    const response = await reviewsPOST(reviewRequest('10.6.2.40', body));
    const data = await readJson(response);
    telegramMode = 'ok';
    assert(response.status === 201 && data.id, 'telegram failure hid the saved review');
    assert(await Review.findById(data.id), 'telegram failure lost the review');
  });

  await run('client cannot override isApproved or source', async () => {
    const body = reviewBody({
      text: 'Спроба підміни службових полів',
      isApproved: true,
      source: 'Admin',
    });
    const data = await readJson(await reviewsPOST(reviewRequest('10.6.2.41', body)));
    const stored = await Review.findById(data.id).lean();
    assert(stored?.isApproved === false, 'client published a review');
    assert(stored?.source === 'Сайт', 'client overrode source');
  });

  await run('HTML in review text is escaped in Telegram', async () => {
    const body = reviewBody({
      name: 'Ann <script>',
      text: 'Текст <b>жирний</b> і <script>alert(1)</script>',
    });
    const before = telegramCalls.length;
    const data = await readJson(await reviewsPOST(reviewRequest('10.6.2.42', body)));
    assert(data.id, 'escape review saved');
    const message = telegramCalls[before]?.text || '';
    assert(!message.includes('<script>'), 'telegram script not escaped');
    assert(message.includes('&lt;script&gt;'), 'telegram missing escaped script');
  });

  await run('CRM can approve and delete a review', async () => {
    const body = reviewBody({ text: 'Відгук для модерації CRM' });
    const created = await readJson(await reviewsPOST(reviewRequest('10.6.2.43', body)));
    assert(created.id, 'crm review missing');
    const approved = await adminReviewsPATCH(
      new Request('http://localhost/api/admin/reviews', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: created.id, isApproved: true }),
      }),
    );
    assert(approved.status === 200, `approve status ${approved.status}`);
    const publicList = (await (await reviewsGET()).json()) as Array<{ _id: string }>;
    assert(
      publicList.some((item) => String(item._id) === created.id),
      'approved review missing from public GET',
    );
    const deleted = await adminReviewsDELETE(
      new Request(`http://localhost/api/admin/reviews?id=${created.id}`, {
        method: 'DELETE',
      }),
    );
    assert(deleted.status === 200, `delete status ${deleted.status}`);
    turnstileAlwaysOk = true;
    const replay = await reviewsPOST(reviewRequest('10.6.2.44', body));
    const replayBody = await readJson(replay);
    turnstileAlwaysOk = false;
    assert(replay.status === 200 && replayBody.id === created.id, 'deleted review replay');
    assert((await Review.countDocuments({ _id: created.id })) === 0, 'deleted review recreated');
    const record = await ReviewIdempotency.findById(body.idempotencyKey).lean();
    const serialized = JSON.stringify(record);
    assert(!serialized.includes(body.text || ''), 'completed record kept review text');
    assert(!serialized.includes(body.name || ''), 'completed record kept review name');
  });

  await run('legacy approved reviews remain publicly visible', async () => {
    await Review.collection.insertOne({
      name: 'Legacy Review',
      text: 'Старий схвалений відгук',
      source: 'Сайт',
      isApproved: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const publicList = (await (await reviewsGET()).json()) as Array<{
      name: string;
      text: string;
    }>;
    assert(
      publicList.some((item) => item.name === 'Legacy Review'),
      'legacy approved review missing',
    );
    const adminList = (await (await adminReviewsGET()).json()) as Array<{
      name: string;
      source?: string;
      isApproved?: boolean;
    }>;
    const legacy = adminList.find((item) => item.name === 'Legacy Review');
    assert(legacy?.source === 'Сайт' && legacy.isApproved === true, 'legacy admin defaults');
  });

  await run('uncertain commit recovery replays the completed review', async () => {
    turnstileAlwaysOk = true;
    const body = reviewBody({ text: 'Відгук після невизначеного commit' });
    createReviewTestHooks.afterSave = async () => {
      throw new Error('simulated uncertain commit');
    };
    const first = await reviewsPOST(reviewRequest('10.6.2.45', body));
    createReviewTestHooks.afterSave = undefined;
    const firstBody = await readJson(first);
    const replay = await readJson(await reviewsPOST(reviewRequest('10.6.2.46', body)));
    turnstileAlwaysOk = false;
    assert(firstBody.id || replay.id, 'uncertain commit lost the review');
    assert(replay.id === (firstBody.id || replay.id), 'uncertain commit replay id');
    assert((await Review.countDocuments({ idempotencyKey: body.idempotencyKey })) === 1, 'uncertain commit duplicate');
  });

  await run('F1 captcha refresh keeps non-captcha submit errors', async () => {
    const captchaError = 'Підтвердіть, що ви не робот, і спробуйте ще раз.';
    assert(
      keepSubmitErrorAfterCaptchaRefresh('Забагато спроб.', captchaError) ===
        'Забагато спроб.',
      '429 error cleared by captcha refresh',
    );
    assert(
      keepSubmitErrorAfterCaptchaRefresh(
        'Сервіс тимчасово недоступний.',
        captchaError,
      ) === 'Сервіс тимчасово недоступний.',
      '503 error cleared by captcha refresh',
    );
    assert(
      keepSubmitErrorAfterCaptchaRefresh('Немає зʼєднання.', captchaError) ===
        'Немає зʼєднання.',
      'network error cleared by captcha refresh',
    );
    assert(
      keepSubmitErrorAfterCaptchaRefresh(captchaError, captchaError) === null,
      'captcha error not cleared after refresh',
    );
  });

  await run('F2 sending locks close actions and stale close timer', async () => {
    assert(canCloseReviewModal(true) === false, 'close allowed while sending');
    assert(canCloseReviewModal(false) === true, 'close blocked while idle');
    assert(
      shouldApplyReviewCloseTimer(1, 2) === false,
      'stale close timer applied to a new modal session',
    );
    assert(
      shouldApplyReviewCloseTimer(3, 3) === true,
      'current close timer skipped',
    );
  });

  await run('F3 completed replay works without captcha', async () => {
    const body = reviewBody({ text: 'Відгук для повтору без капчі' });
    const first = await readJson(await reviewsPOST(reviewRequest('10.6.2.47', body)));
    assert(first.id, 'replay precondition');
    const replay = await reviewsPOST(
      reviewRequest('10.6.2.48', {
        name: body.name,
        text: body.text,
        idempotencyKey: body.idempotencyKey,
      }),
    );
    const replayBody = await readJson(replay);
    assert(replay.status === 200 && replayBody.id === first.id, 'captchaless replay');
    assert(replayBody.replayed === true, 'captchaless replay flag');
    assert(
      (await Review.countDocuments({ idempotencyKey: body.idempotencyKey })) === 1,
      'captchaless replay duplicate',
    );
  });

  await run('F3 new review and takeover still require captcha', async () => {
    const fresh = await reviewsPOST(
      reviewRequest('10.6.2.49', {
        name: 'Olena Review',
        text: 'Новий відгук без капчі',
        idempotencyKey: randomUUID(),
      }),
    );
    assert(fresh.status === 403, `new review without captcha ${fresh.status}`);

    const body = reviewBody({ text: 'Takeover без капчі' });
    const staleKey = body.idempotencyKey;
    if (!staleKey) throw new Error('takeover captcha key');
    await mongoose.connection.collection(ReviewIdempotency.collection.name).insertOne({
      _id: staleKey,
      payloadHash: (await import('../src/lib/review-idempotency')).hashReviewPayload({
        name: body.name || '',
        text: body.text || '',
      }),
      claimId: randomUUID(),
      status: 'pending',
      reviewId: null,
      createdAt: new Date(Date.now() - STALE_PENDING_MS - 50),
      updatedAt: new Date(Date.now() - STALE_PENDING_MS - 50),
    } as never);
    const takeover = await reviewsPOST(
      reviewRequest('10.6.2.50', {
        name: body.name,
        text: body.text,
        idempotencyKey: staleKey,
      }),
    );
    assert(takeover.status === 403, `takeover without captcha ${takeover.status}`);
    assert(
      (await Review.countDocuments({ idempotencyKey: staleKey })) === 0,
      'takeover without captcha created a review',
    );
  });

  await run('F3 client retries uncertain result without a new captcha', async () => {
    assert(
      shouldAllowCaptchalessRetry({ status: null }) === true,
      'network retry blocked',
    );
    assert(
      shouldAllowCaptchalessRetry({ status: 503 }) === true,
      '503 retry blocked',
    );
    assert(
      shouldAllowCaptchalessRetry({
        status: 409,
        code: 'REVIEW_IN_PROGRESS',
      }) === true,
      'in-progress retry blocked',
    );
    assert(
      shouldAllowCaptchalessRetry({ status: 403 }) === false,
      'captcha failure allowed captchaless retry',
    );
    assert(
      canSubmitReview({ captchaToken: null, allowCaptchalessRetry: true }) ===
        true,
      'uncertain retry still required captcha',
    );
    assert(
      canSubmitReview({ captchaToken: null, allowCaptchalessRetry: false }) ===
        false,
      'first submit allowed without captcha',
    );
  });

  await run('R1 success close resets the next modal session', async () => {
    assert(
      reviewModalCloseAction({ isSending: false, isSubmitted: true }) ===
        'reset-success',
      'success close kept the completed session',
    );
    assert(
      reviewModalCloseAction({ isSending: false, isSubmitted: false }) ===
        'keep-draft',
      'error close discarded the draft',
    );
    assert(
      reviewModalCloseAction({ isSending: true, isSubmitted: false }) ===
        'block',
      'close allowed while sending',
    );
    assert(
      shouldApplyReviewCloseTimer(4, 5) === false,
      'stale success timer survived a new session',
    );
  });

  await run('R2 submit and captcha errors stay independent', async () => {
    const captchaError = 'Підтвердіть, що ви не робот, і спробуйте ще раз.';
    const submitError = 'Забагато спроб. Зачекайте хвилину і спробуйте знову.';
    const storedSubmitError: string | null = submitError;
    let storedCaptchaError: string | null = null;
    storedCaptchaError = nextCaptchaErrorAfterTurnstileEvent(
      'error',
      captchaError,
    );
    assert(
      storedSubmitError === submitError,
      'Turnstile onError overwrote the 429 submit error',
    );
    storedCaptchaError = nextCaptchaErrorAfterTurnstileEvent(
      'success',
      captchaError,
    );
    assert(
      storedSubmitError === submitError && storedCaptchaError === null,
      'Turnstile onSuccess cleared the 429 submit error',
    );
    assert(
      keepSubmitErrorAfterCaptchaRefresh(submitError, captchaError) ===
        submitError,
      '429 helper lost the submit error',
    );
  });

  await run('R2 2xx without confirmation stays uncertain', async () => {
    const broken = reviewSubmitOutcome({ status: 201, body: null });
    assert(broken.successId === null, 'broken 201 reported success');
    assert(broken.uncertain === true, 'broken 201 was treated as confirmed');
    assert(
      broken.allowCaptchalessRetry === true,
      'broken 201 blocked captchaless retry',
    );
    const confirmed = reviewSubmitOutcome({
      status: 201,
      body: { success: true, id: '64b0f2c8a1d24e7b9c123456' },
    });
    assert(confirmed.successId === '64b0f2c8a1d24e7b9c123456', 'valid 201 lost');
    assert(confirmed.uncertain === false, 'valid 201 marked uncertain');
    const original = fingerprintReviewPayload({
      name: 'Olena Review',
      text: 'Дуже сподобалась процедура',
    });
    const changed = fingerprintReviewPayload({
      name: 'Olena Review',
      text: 'Інший текст після невизначеної відповіді',
    });
    assert(
      captchalessRetryAllowed({
        allowCaptchalessRetry: true,
        retryFingerprint: original,
        currentFingerprint: original,
      }) === true,
      'original fingerprint lost captchaless retry',
    );
    assert(
      captchalessRetryAllowed({
        allowCaptchalessRetry: true,
        retryFingerprint: original,
        currentFingerprint: changed,
      }) === false,
      'changed fingerprint kept captchaless retry',
    );
  });

  await run('R3 missing idempotency record requires proven payload hash', async () => {
    const body = reviewBody({ text: 'Відгук для відновлення hash' });
    const first = await readJson(
      await reviewsPOST(reviewRequest('10.6.2.51', body)),
    );
    assert(first.id, 'hash restore precondition');
    await mongoose.connection
      .collection(ReviewIdempotency.collection.name)
      .deleteOne({ _id: body.idempotencyKey } as never);
    const conflict = await reviewsPOST(
      reviewRequest('10.6.2.52', {
        name: body.name,
        text: 'Інший текст без службового запису',
        idempotencyKey: body.idempotencyKey,
      }),
    );
    const conflictBody = await readJson(conflict);
    assert(conflict.status === 409, `missing record conflict ${conflict.status}`);
    assert(!conflictBody.id, 'missing record conflict leaked reviewId');
    assert(
      (await Review.countDocuments({ idempotencyKey: body.idempotencyKey })) === 1,
      'missing record conflict created a review',
    );

    await mongoose.connection
      .collection(ReviewIdempotency.collection.name)
      .deleteOne({ _id: body.idempotencyKey } as never);
    const replay = await reviewsPOST(
      reviewRequest('10.6.2.53', {
        name: body.name,
        text: body.text,
        idempotencyKey: body.idempotencyKey,
      }),
    );
    const replayBody = await readJson(replay);
    assert(
      replay.status === 200 && replayBody.id === first.id,
      'restored hash replay failed',
    );
    assert(replayBody.replayed === true, 'restored hash replay flag');
  });

  await run('R3 captchaless and invalid captcha keep the pending claim', async () => {
    const body = reviewBody({ text: 'Takeover не повинен знімати claim' });
    const staleKey = body.idempotencyKey;
    if (!staleKey) throw new Error('claim protection key');
    const originalClaimId = randomUUID();
    await mongoose.connection.collection(ReviewIdempotency.collection.name).insertOne({
      _id: staleKey,
      payloadHash: (await import('../src/lib/review-idempotency')).hashReviewPayload({
        name: body.name || '',
        text: body.text || '',
      }),
      claimId: originalClaimId,
      status: 'pending',
      reviewId: null,
      createdAt: new Date(Date.now() - STALE_PENDING_MS - 50),
      updatedAt: new Date(Date.now() - STALE_PENDING_MS - 50),
    } as never);

    const captchaless = await reviewsPOST(
      reviewRequest('10.6.2.54', {
        name: body.name,
        text: body.text,
        idempotencyKey: staleKey,
      }),
    );
    assert(captchaless.status === 403, `captchaless stale ${captchaless.status}`);
    const afterCaptchaless = await mongoose.connection
      .collection(ReviewIdempotency.collection.name)
      .findOne({ _id: staleKey } as never);
    assert(
      afterCaptchaless?.claimId === originalClaimId,
      'captchaless request removed the pending claim',
    );

    turnstileMode = 'fail';
    const invalid = await reviewsPOST(reviewRequest('10.6.2.55', body));
    turnstileMode = 'ok';
    assert(invalid.status === 403, `invalid takeover captcha ${invalid.status}`);
    const afterInvalid = await mongoose.connection
      .collection(ReviewIdempotency.collection.name)
      .findOne({ _id: staleKey } as never);
    assert(
      afterInvalid?.claimId === originalClaimId,
      'invalid captcha takeover removed the pending claim',
    );
    assert(
      (await Review.countDocuments({ idempotencyKey: staleKey })) === 0,
      'claim protection created a review',
    );
  });

  const failed = results.filter((item) => !item.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  createReviewTestHooks.afterSave = undefined;
  await mongoose.disconnect().catch(() => undefined);
  await proxy.stop();
  await replset.stop();
  if (failed.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
