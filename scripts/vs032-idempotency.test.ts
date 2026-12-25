/**
 * Isolated VS-03.2 regression: public lead idempotency.
 * MongoMemoryReplSet + mock Telegram, Turnstile, and Groq.
 * Does not use production Mongo, Atlas, Vercel, or real notifications.
 */
import { randomUUID } from 'crypto';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';

type TelegramMode = 'ok' | '500';

let telegramMode: TelegramMode = 'ok';
let telegramCalls: { text: string }[] = [];
let groqCalls = 0;
const usedCaptchaTokens = new Set<string>();
let turnstileAlwaysOk = false;
let turnstileMode: 'ok' | 'throw' | 'timeout' | 'bad-json' | 'http-500' = 'ok';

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

    if (url.includes('api.groq.com')) {
      groqCalls += 1;
      return jsonResponse(200, {
        choices: [{ message: { content: 'mock-ai-summary' } }],
      });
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
    await sleep(20);
  }
  throw new Error(message);
}

type LeadBody = {
  name?: string;
  contact?: string;
  experience?: string;
  selections?: string[];
  type?: string;
  captcha?: string;
  idempotencyKey?: string;
};

function leadRequest(
  ip: string,
  body: LeadBody,
  path = '/api/leads',
) {
  return new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-forwarded-for': ip,
    },
    body: JSON.stringify(body),
  });
}

function bookingBody(overrides: LeadBody = {}): LeadBody {
  return {
    name: 'Olena Booking',
    contact: '+380501112233',
    selections: ["Women's Waxing", 'Час: Ранок'],
    type: 'Запис з кнопки',
    captcha: `tok-${randomUUID()}`,
    idempotencyKey: randomUUID(),
    ...overrides,
  };
}

function quizBody(overrides: LeadBody = {}): LeadBody {
  return {
    name: 'Ira Quiz',
    contact: '+380671112233',
    experience: 'Ні, планую прийти вперше',
    selections: ['Швидкість процедури'],
    type: 'Квіз',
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
  };
}

async function main() {
  const replset = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  process.env.MONGODB_URI = replset.getUri();
  process.env.TELEGRAM_BOT_TOKEN = 'test-token';
  process.env.TELEGRAM_CHAT_ID = '1000';
  process.env.TURNSTILE_SECRET_KEY = 'test-turnstile';
  process.env.TELEGRAM_TIMEOUT_MS = '40';
  process.env.GROQ_API_KEY = 'test-dummy-key';
  process.env.MONITOR_ALERT_COOLDOWN_MS = '40';

  installFetchMock();

  const { createPublicLead, createLeadTestHooks } = await import(
    '../src/lib/create-lead'
  );
  const { readLeadSuccess } = await import('../src/lib/lead-submit-key');
  const { releasePendingClaim } = await import('../src/lib/lead-idempotency');
  const { POST: publicPOST } = await import('../src/app/api/leads/route');
  const { POST: legacyPOST } = await import('../src/app/api/admin/leads/route');
  const Lead = (await import('../src/models/Lead')).default;
  const LeadIdempotency = (await import('../src/models/LeadIdempotency'))
    .default;
  const connectToDatabase = (await import('../src/lib/mongodb')).default;
  await connectToDatabase();

  const results: { name: string; ok: boolean; detail?: string }[] = [];
  let ipSeq = 1;
  const nextIp = () => `10.3.2.${ipSeq++}`;

  async function run(name: string, fn: () => Promise<void>) {
    telegramCalls = [];
    groqCalls = 0;
    telegramMode = 'ok';
    turnstileAlwaysOk = false;
    turnstileMode = 'ok';
    usedCaptchaTokens.clear();
    createLeadTestHooks.beforeSave = undefined;
    createLeadTestHooks.afterSave = undefined;
    await Lead.deleteMany({});
    await LeadIdempotency.deleteMany({});
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        fn(),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`timed out after 25s: ${name}`));
          }, 25_000);
        }),
      ]);
      results.push({ name, ok: true });
      console.log(`PASS ${name}`);
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      results.push({ name, ok: false, detail });
      console.error(`FAIL ${name}: ${detail}`);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  await run('readLeadSuccess accepts only Mongo ObjectId values', async () => {
    assert(
      readLeadSuccess({ success: true, id: '6b2e56a12d8bbc741cbb8230' }) ===
        '6b2e56a12d8bbc741cbb8230',
      'valid object id accepted',
    );
    assert(
      readLeadSuccess({
        success: true,
        id: { $oid: '6b2e56a12d8bbc741cbb8230' },
      }) === '6b2e56a12d8bbc741cbb8230',
      'extended json object id accepted',
    );
    for (const id of [false, {}, 0, '   ', 'not-an-object-id', '6b2e56a12d8bbc741cbb8230 ']) {
      assert(
        readLeadSuccess({ success: true, id }) === null,
        `invalid id rejected: ${JSON.stringify(id)}`,
      );
    }
  });

  await run('ordinary booking lead', async () => {
    const body = bookingBody();
    const res = await publicPOST(leadRequest(nextIp(), body));
    const json = await readJson(res);
    assert(res.status === 200 && json.success && json.id, 'booking created');
    assert((await Lead.countDocuments()) === 1, 'one booking lead');
    const lead = await Lead.findById(json.id).lean();
    assert(lead?.type === 'Запис з кнопки', 'booking type stored');
    assert(lead?.notify?.lead?.status === 'sent', 'booking telegram sent');
  });

  await run('ordinary quiz lead', async () => {
    const body = quizBody();
    const res = await publicPOST(leadRequest(nextIp(), body));
    const json = await readJson(res);
    assert(res.status === 200 && json.success && json.id, 'quiz created');
    const lead = await Lead.findById(json.id).lean();
    assert(lead?.type === 'Квіз', 'quiz type stored');
    assert(lead?.experience === body.experience, 'quiz experience stored');
  });

  await run('double submit same key creates one lead', async () => {
    const key = randomUUID();
    const captcha = `tok-${randomUUID()}`;
    const body = bookingBody({ idempotencyKey: key, captcha });
    const ip = nextIp();
    const first = await readJson(await createPublicLead(leadRequest(ip, body)));
    const second = await readJson(
      await createPublicLead(
        leadRequest(ip, { ...body, captcha: `tok-${randomUUID()}` }),
      ),
    );
    assert(first.id && second.id === first.id, 'same leadId on double submit');
    assert(second.replayed === true, 'second response is replay');
    assert((await Lead.countDocuments()) === 1, 'one lead after double submit');
  });

  await run('10 parallel identical requests create one lead', async () => {
    const key = randomUUID();
    const body = quizBody({
      idempotencyKey: key,
      captcha: `tok-${randomUUID()}`,
    });
    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        createPublicLead(leadRequest(nextIp(), { ...body })),
      ),
    );
    const payloads = await Promise.all(responses.map(readJson));
    const ids = new Set(payloads.map((item) => item.id).filter(Boolean));
    const successes = payloads.filter((item) => item.success && item.id);
    assert(successes.length === 10, `all 10 succeeded, got ${successes.length}`);
    assert(ids.size === 1, `one shared leadId, got ${ids.size}`);
    assert((await Lead.countDocuments()) === 1, 'one lead after 10 parallels');
  });

  await run('lost response after save returns original leadId', async () => {
    const body = bookingBody();
    const first = await readJson(
      await createPublicLead(leadRequest(nextIp(), body)),
    );
    assert(first.id, 'first save succeeded');
    const retry = await readJson(
      await createPublicLead(
        leadRequest(nextIp(), {
          ...body,
          captcha: `tok-${randomUUID()}`,
        }),
      ),
    );
    assert(retry.id === first.id, 'retry returns original id');
    assert(retry.replayed === true, 'retry marked replayed');
    assert((await Lead.countDocuments()) === 1, 'no second lead after lost response');
  });

  await run('retry with used captcha after save', async () => {
    const captcha = `tok-${randomUUID()}`;
    const body = quizBody({ captcha });
    const first = await readJson(
      await createPublicLead(leadRequest(nextIp(), body)),
    );
    assert(first.id, 'saved before used-captcha retry');
    const retryRes = await createPublicLead(
      leadRequest(nextIp(), { ...body, captcha }),
    );
    const retry = await readJson(retryRes);
    assert(retryRes.status === 200, 'used captcha retry accepted');
    assert(retry.id === first.id, 'used captcha retry returns original id');
    assert((await Lead.countDocuments()) === 1, 'used captcha did not duplicate');
  });

  await run('retry with refreshed captcha after save', async () => {
    const body = bookingBody();
    const first = await readJson(
      await createPublicLead(leadRequest(nextIp(), body)),
    );
    const retry = await readJson(
      await createPublicLead(
        leadRequest(nextIp(), {
          ...body,
          captcha: `tok-${randomUUID()}`,
        }),
      ),
    );
    assert(retry.id === first.id, 'refreshed captcha returns original id');
    assert((await Lead.countDocuments()) === 1, 'refreshed captcha no duplicate');
  });

  await run('same key with different data is rejected', async () => {
    const key = randomUUID();
    const firstBody = bookingBody({ idempotencyKey: key });
    const first = await readJson(
      await createPublicLead(leadRequest(nextIp(), firstBody)),
    );
    assert(first.id, 'original saved');
    const conflict = await createPublicLead(
      leadRequest(nextIp(), {
        ...firstBody,
        name: 'Інше імʼя',
        captcha: `tok-${randomUUID()}`,
      }),
    );
    const json = await readJson(conflict);
    assert(conflict.status === 409, `conflict status, got ${conflict.status}`);
    assert(!json.success, 'conflict is not success');
    assert((await Lead.countDocuments()) === 1, 'conflict did not create lead');
  });

  await run('different keys with same phone create two leads', async () => {
    const phone = '+380501234567';
    const first = await readJson(
      await createPublicLead(
        leadRequest(nextIp(), bookingBody({ contact: phone })),
      ),
    );
    const second = await readJson(
      await createPublicLead(
        leadRequest(nextIp(), bookingBody({ contact: phone })),
      ),
    );
    assert(first.id && second.id && first.id !== second.id, 'two distinct leads');
    assert((await Lead.countDocuments()) === 2, 'same phone allowed twice');
  });

  await run('MongoDB error before save creates no lead', async () => {
    createLeadTestHooks.beforeSave = async () => {
      throw new Error('mongo_down');
    };
    const body = bookingBody();
    let failed = false;
    try {
      const res = await createPublicLead(leadRequest(nextIp(), body));
      failed = res.status >= 500;
    } catch {
      failed = true;
    }
    assert(failed, 'save error surfaced');
    assert((await Lead.countDocuments()) === 0, 'no lead after mongo error');

    createLeadTestHooks.beforeSave = undefined;
    const retry = await readJson(
      await createPublicLead(
        leadRequest(nextIp(), {
          ...body,
          captcha: `tok-${randomUUID()}`,
        }),
      ),
    );
    assert(retry.success && retry.id, 'retry after mongo error can save');
    assert((await Lead.countDocuments()) === 1, 'one lead after recovered save');
  });

  await run('Telegram failure after save still returns lead', async () => {
    telegramMode = '500';
    const body = quizBody();
    const res = await createPublicLead(leadRequest(nextIp(), body));
    const json = await readJson(res);
    assert(res.status === 200 && json.id, 'client success despite telegram');
    const lead = await Lead.findById(json.id).lean();
    assert(lead?.notify?.lead?.status === 'failed', 'telegram marked failed');
    const retry = await readJson(
      await createPublicLead(
        leadRequest(nextIp(), {
          ...body,
          captcha: `tok-${randomUUID()}`,
        }),
      ),
    );
    assert(retry.id === json.id, 'retry after telegram failure is same lead');
    assert((await Lead.countDocuments()) === 1, 'telegram failure no duplicate');
  });

  await run('VS-02 notifications are created once', async () => {
    const body = bookingBody();
    const first = await readJson(
      await createPublicLead(leadRequest(nextIp(), body)),
    );
    const leadMsgs = telegramCalls.filter((c) => c.text.includes('НОВА ЗАЯВКА'));
    const agentMsgs = telegramCalls.filter((c) =>
      c.text.includes('Асистент CRM'),
    );
    assert(leadMsgs.length === 1, 'one lead telegram');
    assert(agentMsgs.length === 1, 'one agent telegram');
    const groqAfterFirst = groqCalls;
    await createPublicLead(
      leadRequest(nextIp(), {
        ...body,
        captcha: `tok-${randomUUID()}`,
      }),
    );
    assert(
      telegramCalls.filter((c) => c.text.includes('НОВА ЗАЯВКА')).length === 1,
      'retry did not resend lead telegram',
    );
    assert(
      telegramCalls.filter((c) => c.text.includes('Асистент CRM')).length === 1,
      'retry did not resend agent telegram',
    );
    assert(groqCalls === groqAfterFirst, 'retry did not regenerate AI');
    const lead = await Lead.findById(first.id).lean();
    assert(lead?.notify?.lead?.status === 'sent', 'original notify stays sent');
  });

  await run('legacy endpoint is idempotent with a key', async () => {
    const body = bookingBody();
    const first = await readJson(
      await legacyPOST(leadRequest(nextIp(), body, '/api/admin/leads')),
    );
    const second = await readJson(
      await legacyPOST(
        leadRequest(
          nextIp(),
          { ...body, captcha: `tok-${randomUUID()}` },
          '/api/admin/leads',
        ),
      ),
    );
    assert(first.id && second.id === first.id, 'legacy retry returns original');
    assert((await Lead.countDocuments()) === 1, 'legacy endpoint one lead');
  });

  await run('old client without key still creates a lead', async () => {
    turnstileAlwaysOk = true;
    const body = {
      name: 'Legacy Client',
      contact: '+380501110000',
      experience: 'none',
      selections: ['test'],
      type: 'Quiz',
      captcha: 'ok',
    };
    const first = await readJson(
      await createPublicLead(leadRequest(nextIp(), body)),
    );
    const second = await readJson(
      await createPublicLead(leadRequest(nextIp(), body)),
    );
    assert(first.success && first.id, 'legacy client first lead');
    assert(second.success && second.id, 'legacy client second lead');
    assert(first.id !== second.id, 'no-key requests are not deduplicated');
    assert((await Lead.countDocuments()) === 2, 'old client can create twice');
  });

  await run('new lead after previous success', async () => {
    const phone = '+380509998877';
    const first = await readJson(
      await createPublicLead(
        leadRequest(nextIp(), bookingBody({ contact: phone })),
      ),
    );
    const second = await readJson(
      await createPublicLead(
        leadRequest(
          nextIp(),
          bookingBody({
            contact: phone,
            selections: ["Women's Waxing", 'Час: Вечір'],
          }),
        ),
      ),
    );
    assert(first.id && second.id && first.id !== second.id, 'new key new lead');
    assert((await Lead.countDocuments()) === 2, 'second intentional lead stored');
  });

  await run('new lead without valid captcha is rejected', async () => {
    const res = await createPublicLead(
      leadRequest(nextIp(), bookingBody({ captcha: 'already-used' })),
    );
    usedCaptchaTokens.add('already-used');
    const again = await createPublicLead(
      leadRequest(
        nextIp(),
        bookingBody({
          captcha: 'already-used',
          idempotencyKey: randomUUID(),
        }),
      ),
    );
    assert(res.status === 200, 'first unused token accepted');
    assert(again.status === 403, 'used captcha cannot create a new lead');
    assert((await Lead.countDocuments()) === 1, 'invalid captcha created no extra lead');
  });

  await run('captcha token is not part of business-data hash', async () => {
    const body = quizBody();
    const first = await readJson(
      await createPublicLead(leadRequest(nextIp(), body)),
    );
    const retry = await createPublicLead(
      leadRequest(nextIp(), {
        ...body,
        captcha: `tok-${randomUUID()}`,
      }),
    );
    const json = await readJson(retry);
    assert(retry.status === 200, 'different captcha is not a data conflict');
    assert(json.id === first.id, 'same business data replays');
  });

  async function backdatePendingClaim(key: string) {
    await LeadIdempotency.updateOne(
      { _id: key },
      { $set: { updatedAt: new Date(Date.now() - 21_000) } },
      { timestamps: false },
    );
  }

  await run('F1 stale owner cannot create a second lead', async () => {
    const key = randomUUID();
    const body = bookingBody({ idempotencyKey: key, captcha: `tok-${randomUUID()}` });
    let releaseA: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let paused = false;
    createLeadTestHooks.beforeSave = async () => {
      if (paused) return;
      paused = true;
      await gate;
    };

    const aPromise = createPublicLead(leadRequest(nextIp(), body));
    try {
      await waitUntil(() => paused, 5_000, 'stale owner paused before save');
      await backdatePendingClaim(key);
      const bRes = await createPublicLead(
        leadRequest(nextIp(), { ...body, captcha: `tok-${randomUUID()}` }),
      );
      const bJson = await readJson(bRes);
      assert(bRes.status === 200 && bJson.id, 'takeover owner saved');
      releaseA();
      const aRes = await aPromise;
      const aJson = await readJson(aRes);
      const cRes = await createPublicLead(
        leadRequest(nextIp(), { ...body, captcha: `tok-${randomUUID()}` }),
      );
      const cJson = await readJson(cRes);
      const ids = [aJson.id, bJson.id, cJson.id].filter(Boolean);
      assert((await Lead.countDocuments()) === 1, 'one lead after stale A/B/C');
      assert(new Set(ids).size === 1, `stable leadId, got ${ids.join(',')}`);
      assert(cJson.id === bJson.id, 'retry returns same id');
      assert(
        telegramCalls.filter((c) => c.text.includes('НОВА ЗАЯВКА')).length === 1,
        'one lead telegram after stale race',
      );
      assert(
        telegramCalls.filter((c) => c.text.includes('Асистент CRM')).length === 1,
        'one agent telegram after stale race',
      );
      assert(groqCalls === 1, `AI generated once, got ${groqCalls}`);
    } finally {
      releaseA();
      await aPromise.catch(() => undefined);
    }
  });

  await run('F1 takeover owner saves once and stale owner cannot finish', async () => {
    const key = randomUUID();
    const body = bookingBody({ idempotencyKey: key, captcha: `tok-${randomUUID()}` });
    let releaseA: () => void = () => {};
    let releaseB: () => void = () => {};
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    const gateB = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    let pauseCount = 0;
    createLeadTestHooks.beforeSave = async () => {
      const pauseIndex = ++pauseCount;
      if (pauseIndex === 1) await gateA;
      if (pauseIndex === 2) await gateB;
    };

    const aPromise = createPublicLead(leadRequest(nextIp(), body));
    let bPromise: Promise<Response> | null = null;
    try {
      await waitUntil(() => pauseCount >= 1, 5_000, 'original owner paused before save');
      await backdatePendingClaim(key);
      bPromise = createPublicLead(
        leadRequest(nextIp(), { ...body, captcha: `tok-${randomUUID()}` }),
      );
      await waitUntil(() => pauseCount >= 2, 5_000, 'new owner reached save after takeover');
      const pendingAfterTakeover = await LeadIdempotency.findById(key).lean();
      releaseA();
      const aRes = await aPromise;
      const aJson = await readJson(aRes);
      assert(aRes.status === 409, `stale owner got ${aRes.status}`);
      assert(!aJson.success, 'stale owner did not report success');
      const stillPending = await LeadIdempotency.findById(key).lean();
      assert(stillPending?.status === 'pending', 'stale owner kept foreign pending');
      assert(
        stillPending?.claimId === pendingAfterTakeover?.claimId,
        'stale owner did not replace new claim',
      );
      await releasePendingClaim(key, 'not-the-owner');
      const afterForeignRelease = await LeadIdempotency.findById(key).lean();
      assert(afterForeignRelease?.status === 'pending', 'foreign release ignored');
      releaseB();
      const bRes = await bPromise;
      const bJson = await readJson(bRes);
      assert(bRes.status === 200 && bJson.id, 'new owner saved');
      const cJson = await readJson(
        await createPublicLead(
          leadRequest(nextIp(), { ...body, captcha: `tok-${randomUUID()}` }),
        ),
      );
      assert(cJson.id === bJson.id, 'retry returns takeover leadId');
      assert((await Lead.countDocuments()) === 1, 'takeover created one lead');
      assert(
        telegramCalls.filter((c) => c.text.includes('НОВА ЗАЯВКА')).length === 1,
        'takeover sent one lead telegram',
      );
      assert(groqCalls === 1, `takeover reused prepared AI, got ${groqCalls}`);
    } finally {
      releaseA();
      releaseB();
      await aPromise.catch(() => undefined);
      if (bPromise) await bPromise.catch(() => undefined);
    }
  });

  await run('F1 lost response after commit returns original lead', async () => {
    const body = bookingBody();
    createLeadTestHooks.afterSave = async () => {
      throw new Error('lost_after_commit');
    };
    let firstId: string | undefined;
    try {
      const first = await createPublicLead(leadRequest(nextIp(), body));
      const json = await readJson(first);
      firstId = json.id;
    } catch {
      // route-level callers convert this to 500; direct call may throw
    }
    createLeadTestHooks.afterSave = undefined;
    const saved = await Lead.findOne({ idempotencyKey: body.idempotencyKey }).lean();
    assert(saved?._id, 'lead committed before lost response');
    const retry = await readJson(
      await createPublicLead(
        leadRequest(nextIp(), { ...body, captcha: `tok-${randomUUID()}` }),
      ),
    );
    assert(retry.id === String(saved!._id), 'retry returns committed leadId');
    if (firstId) assert(firstId === retry.id, 'first response id matches');
    assert((await Lead.countDocuments()) === 1, 'lost response after commit no duplicate');
  });

  await run('F2 Turnstile network throw releases own claim', async () => {
    turnstileMode = 'throw';
    const body = bookingBody();
    const first = await publicPOST(leadRequest(nextIp(), body));
    assert(first.status === 403 || first.status === 500, 'throw is controlled');
    assert((await Lead.countDocuments()) === 0, 'no lead after turnstile throw');
    assert(
      (await LeadIdempotency.countDocuments({ status: 'pending' })) === 0,
      'no hung reservation after throw',
    );
    turnstileMode = 'ok';
    const retryStarted = Date.now();
    const retry = await createPublicLead(
      leadRequest(nextIp(), { ...body, captcha: `tok-${randomUUID()}` }),
    );
    const json = await readJson(retry);
    assert(retry.status === 200 && json.id, 'retry after throw succeeds');
    assert(Date.now() - retryStarted < 3000, 'retry did not wait on stale claim');
    assert((await Lead.countDocuments()) === 1, 'one lead after recovered captcha');
  });

  await run('F2 Turnstile timeout releases own claim', async () => {
    process.env.TURNSTILE_TIMEOUT_MS = '60';
    turnstileMode = 'timeout';
    const body = quizBody();
    const first = await publicPOST(leadRequest(nextIp(), body));
    assert(first.status === 403, `timeout status ${first.status}`);
    assert((await LeadIdempotency.countDocuments()) === 0, 'timeout left no claim');
    turnstileMode = 'ok';
    process.env.TURNSTILE_TIMEOUT_MS = '5000';
    const retry = await readJson(
      await createPublicLead(
        leadRequest(nextIp(), { ...body, captcha: `tok-${randomUUID()}` }),
      ),
    );
    assert(retry.success && retry.id, 'retry after timeout succeeds');
  });

  await run('F2 invalid Turnstile response releases own claim', async () => {
    turnstileMode = 'bad-json';
    const body = bookingBody();
    const first = await publicPOST(leadRequest(nextIp(), body));
    assert(first.status === 403, 'invalid turnstile body rejected');
    assert((await LeadIdempotency.countDocuments()) === 0, 'bad json left no claim');
    turnstileMode = 'http-500';
    const second = await publicPOST(
      leadRequest(nextIp(), bookingBody({ idempotencyKey: randomUUID() })),
    );
    assert(second.status === 403, 'turnstile http error rejected');
    assert((await Lead.countDocuments()) === 0, 'invalid turnstile created no lead');
  });

  await run('R1 recovery does not replay a different payload', async () => {
    const ip = nextIp();
    const key = randomUUID();
    const captchaA = `tok-${randomUUID()}`;
    const bodyA = bookingBody({
      idempotencyKey: key,
      captcha: captchaA,
      name: 'Olena Booking',
      contact: '+380501112233',
    });
    const bodyC = bookingBody({
      idempotencyKey: key,
      name: 'Iryna Other',
      contact: '+380671119999',
      captcha: `tok-${randomUUID()}`,
    });
    let releaseA: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let paused = false;
    createLeadTestHooks.beforeSave = async () => {
      if (paused) return;
      paused = true;
      await gate;
    };

    const aPromise = createPublicLead(leadRequest(ip, bodyA));
    try {
      await waitUntil(() => paused, 5_000, 'A paused before save');
      await backdatePendingClaim(key);
      const bRes = await createPublicLead(
        leadRequest(ip, { ...bodyA, captcha: captchaA }),
      );
      assert(bRes.status === 403, `B used captcha got ${bRes.status}`);
      assert(
        (await LeadIdempotency.countDocuments({ _id: key })) === 0,
        'B released the reservation',
      );
      const cRes = await createPublicLead(leadRequest(ip, bodyC));
      const cJson = await readJson(cRes);
      assert(cRes.status === 200 && cJson.id, 'C saved with a new payload');
      const completedBeforeA = await LeadIdempotency.findById(key).lean();
      releaseA();
      const aRes = await aPromise;
      const aJson = await readJson(aRes);
      assert(aRes.status === 409, `A recovery got ${aRes.status}`);
      assert(!aJson.success, 'A recovery is not success');
      assert(!aJson.replayed, 'A recovery is not a replay');
      assert(!aJson.id, 'A did not receive a foreign leadId');
      assert(aJson.id !== cJson.id, 'A response does not expose C leadId');
      const savedC = await Lead.findById(cJson.id).lean();
      assert(savedC?.name === bodyC.name, 'C name unchanged');
      assert(savedC?.contact === bodyC.contact, 'C contact unchanged');
      const completedAfterA = await LeadIdempotency.findById(key).lean();
      assert(completedAfterA?.status === 'completed', 'C reservation stayed completed');
      assert(
        String(completedAfterA?.leadId) === String(completedBeforeA?.leadId),
        'C leadId unchanged',
      );
      assert(
        completedAfterA?.payloadHash === completedBeforeA?.payloadHash,
        'C payloadHash unchanged',
      );
      assert((await Lead.countDocuments()) === 1, 'R1 created one lead');
      assert(
        telegramCalls.filter((c) => c.text.includes('НОВА ЗАЯВКА')).length === 1,
        'R1 sent one lead telegram',
      );
      assert(
        telegramCalls.filter((c) => c.text.includes('Асистент CRM')).length === 1,
        'R1 sent one agent telegram',
      );
    } finally {
      releaseA();
      await aPromise.catch(() => undefined);
    }
  });

  await run('R2 completed record does not keep prepared texts', async () => {
    const body = bookingBody();
    const saved = await readJson(
      await createPublicLead(leadRequest(nextIp(), body)),
    );
    assert(saved.id, 'lead saved');
    const record = await LeadIdempotency.findById(body.idempotencyKey).lean();
    assert(record?.status === 'completed', 'record completed');
    assert(String(record?.leadId) === saved.id, 'completed leadId stored');
    assert(record?.payloadHash, 'payloadHash kept');
    assert(!record?.preparedAiSummary, 'completed cleared preparedAiSummary');
    assert(!record?.preparedLeadText, 'completed cleared preparedLeadText');
    assert(!record?.preparedAgentText, 'completed cleared preparedAgentText');
    const serialized = JSON.stringify(record);
    assert(!serialized.includes(body.contact || ''), 'completed record has no contact');
    assert(!serialized.includes(body.name || ''), 'completed record has no name');
  });

  await run('R2 replay still returns the original leadId', async () => {
    const body = bookingBody();
    const first = await readJson(
      await createPublicLead(leadRequest(nextIp(), body)),
    );
    const replay = await readJson(
      await createPublicLead(
        leadRequest(nextIp(), { ...body, captcha: `tok-${randomUUID()}` }),
      ),
    );
    assert(replay.replayed === true, 'retry is a replay');
    assert(replay.id === first.id, 'replay returns original leadId');
    assert((await Lead.countDocuments()) === 1, 'replay created no extra lead');
  });

  await run('R2 takeover still reuses prepared AI once', async () => {
    const key = randomUUID();
    const body = bookingBody({ idempotencyKey: key, captcha: `tok-${randomUUID()}` });
    let releaseA: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let paused = false;
    createLeadTestHooks.beforeSave = async () => {
      if (paused) return;
      paused = true;
      await gate;
    };

    const aPromise = createPublicLead(leadRequest(nextIp(), body));
    try {
      await waitUntil(() => paused, 5_000, 'R2 owner paused before save');
      const pending = await LeadIdempotency.findById(key).lean();
      assert(pending?.preparedLeadText, 'pending kept prepared lead text');
      assert(
        String(pending?.preparedLeadText).includes(body.contact || ''),
        'pending prepared text still has contact for takeover',
      );
      await backdatePendingClaim(key);
      const bRes = await createPublicLead(
        leadRequest(nextIp(), { ...body, captcha: `tok-${randomUUID()}` }),
      );
      const bJson = await readJson(bRes);
      assert(bRes.status === 200 && bJson.id, 'takeover saved');
      releaseA();
      await aPromise;
      const completed = await LeadIdempotency.findById(key).lean();
      assert(completed?.status === 'completed', 'takeover completed');
      assert(!completed?.preparedLeadText, 'takeover cleared prepared texts');
      assert(groqCalls === 1, `takeover reused prepared AI, got ${groqCalls}`);
      assert((await Lead.countDocuments()) === 1, 'takeover created one lead');
    } finally {
      releaseA();
      await aPromise.catch(() => undefined);
    }
  });

  await run('R2 recovery to completed clears prepared texts', async () => {
    const body = bookingBody();
    const saved = await readJson(
      await createPublicLead(leadRequest(nextIp(), body)),
    );
    assert(saved.id, 'lead saved for recovery');
    await LeadIdempotency.updateOne(
      { _id: body.idempotencyKey },
      {
        $set: {
          status: 'pending',
          leadId: null,
          preparedAiSummary: 'tmp-ai',
          preparedLeadText: `Контакт: ${body.contact}`,
          preparedAgentText: `Чернетка: ${body.contact}`,
        },
      },
      { timestamps: false },
    );
    const recovered = await readJson(
      await createPublicLead(
        leadRequest(nextIp(), { ...body, captcha: `tok-${randomUUID()}` }),
      ),
    );
    assert(recovered.id === saved.id, 'recovery returns original leadId');
    const record = await LeadIdempotency.findById(body.idempotencyKey).lean();
    assert(record?.status === 'completed', 'recovery marked completed');
    assert(!record?.preparedAiSummary, 'recovery cleared preparedAiSummary');
    assert(!record?.preparedLeadText, 'recovery cleared preparedLeadText');
    assert(!record?.preparedAgentText, 'recovery cleared preparedAgentText');
    assert(
      !JSON.stringify(record).includes(body.contact || ''),
      'recovery record has no contact',
    );
  });

  await run('R2 deleted lead leaves no contact texts in idempotency', async () => {
    const body = bookingBody();
    const saved = await readJson(
      await createPublicLead(leadRequest(nextIp(), body)),
    );
    assert(saved.id, 'lead saved before delete');
    await Lead.deleteMany({});
    const record = await LeadIdempotency.findById(body.idempotencyKey).lean();
    assert(record?.payloadHash, 'payloadHash remains after lead delete');
    assert(String(record?.leadId) === saved.id, 'leadId remains after lead delete');
    assert(!record?.preparedLeadText, 'no prepared lead text after delete');
    assert(!record?.preparedAgentText, 'no prepared agent text after delete');
    const serialized = JSON.stringify(record);
    assert(!serialized.includes(body.contact || ''), 'no phone after lead delete');
    assert(!serialized.includes(body.name || ''), 'no name after lead delete');
  });

  const failed = results.filter((item) => !item.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  await mongoose.disconnect();
  await replset.stop();
  if (failed.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
