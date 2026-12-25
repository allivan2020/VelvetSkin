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
    usedCaptchaTokens.clear();
    createLeadTestHooks.beforeSave = undefined;
    createLeadTestHooks.afterSave = undefined;
    await Lead.deleteMany({});
    await LeadIdempotency.deleteMany({});
    try {
      await fn();
      results.push({ name, ok: true });
      console.log(`PASS ${name}`);
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      results.push({ name, ok: false, detail });
      console.error(`FAIL ${name}: ${detail}`);
    }
  }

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
