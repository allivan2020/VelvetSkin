/**
 * Isolated VS-04.3 regression: booking/quiz submit error handling.
 * MongoMemoryReplSet + mock Telegram, Turnstile, and Groq.
 * Does not use production Mongo, Atlas, Vercel, or real notifications.
 */
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';

type TelegramMode = 'ok' | '500';

let telegramMode: TelegramMode = 'ok';
let telegramCalls: { text: string }[] = [];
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
  selections?: string[];
  type?: string;
  captcha?: string;
  idempotencyKey?: string;
};

function leadRequest(ip: string, body: LeadBody) {
  return new Request('http://localhost/api/leads', {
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
  const replset = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  process.env.MONGODB_URI = replset.getUri();
  process.env.TELEGRAM_BOT_TOKEN = 'test-token';
  process.env.TELEGRAM_CHAT_ID = '1000';
  process.env.TURNSTILE_SECRET_KEY = 'test-turnstile';
  process.env.TELEGRAM_TIMEOUT_MS = '40';
  process.env.GROQ_API_KEY = 'test-dummy-key';

  installFetchMock();

  const { createLeadTestHooks } = await import('../src/lib/create-lead');
  const { POST: publicPOST } = await import('../src/app/api/leads/route');
  const {
    classifyLeadSubmitFailure,
    leadSubmitErrorMessageKey,
    nextBookingCaptchaErrorAfterTurnstileEvent,
    shouldApplyBookingSessionTimer,
    LEAD_CONFLICT_CODE,
    LEAD_IN_PROGRESS_CODE,
  } = await import('../src/lib/lead-submit-error');
  const { hashLeadPayload } = await import('../src/lib/lead-idempotency');
  const Lead = (await import('../src/models/Lead')).default;
  const LeadIdempotency = (await import('../src/models/LeadIdempotency'))
    .default;
  const connectToDatabase = (await import('../src/lib/mongodb')).default;
  await connectToDatabase();

  const results: { name: string; ok: boolean; detail?: string }[] = [];
  let ipSeq = 1;
  const nextIp = () => `10.4.3.${ipSeq++}`;

  async function run(name: string, fn: () => Promise<void>) {
    telegramCalls = [];
    telegramMode = 'ok';
    turnstileAlwaysOk = false;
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

  await run('client maps HTTP and uncertain booking failures', async () => {
    assert(
      classifyLeadSubmitFailure({ status: 400, body: { error: 'bad' } }) ===
        'invalid',
      '400',
    );
    assert(
      classifyLeadSubmitFailure({ status: 403, body: { error: 'captcha' } }) ===
        'captcha',
      '403',
    );
    assert(
      classifyLeadSubmitFailure({
        status: 409,
        body: { error: 'conflict', code: LEAD_CONFLICT_CODE },
      }) === 'conflict',
      '409 conflict',
    );
    assert(
      classifyLeadSubmitFailure({
        status: 409,
        body: { error: 'wait', code: LEAD_IN_PROGRESS_CODE },
      }) === 'inProgress',
      '409 in progress',
    );
    assert(
      classifyLeadSubmitFailure({
        status: 409,
        body: { error: 'Заявка ще зберігається. Спробуйте ще раз.' },
      }) === 'inProgress',
      '409 in progress without code',
    );
    assert(
      classifyLeadSubmitFailure({
        status: 409,
        body: { error: 'Цей ключ заявки вже використано з іншими даними.' },
      }) === 'conflict',
      '409 conflict without code',
    );
    assert(
      classifyLeadSubmitFailure({ status: 429, body: { error: 'rate' } }) ===
        'rateLimit',
      '429',
    );
    assert(
      classifyLeadSubmitFailure({ status: 500, body: { error: 'boom' } }) ===
        'server',
      '500',
    );
    assert(
      classifyLeadSubmitFailure({ status: 503, body: { error: 'down' } }) ===
        'unavailable',
      '503',
    );
    assert(
      classifyLeadSubmitFailure({ status: null, body: null }) === 'network',
      'network',
    );
    assert(
      classifyLeadSubmitFailure({ status: 200, body: null }) === 'unconfirmed',
      'broken json',
    );
    assert(
      classifyLeadSubmitFailure({
        status: 200,
        body: { success: true, id: 'not-an-object-id' },
      }) === 'unconfirmed',
      'invalid success id',
    );
    assert(
      leadSubmitErrorMessageKey('rateLimit') === 'errors.rateLimit',
      'rate limit key',
    );
    assert(
      leadSubmitErrorMessageKey('unconfirmed') === 'errors.unconfirmed',
      'unconfirmed key',
    );
  });

  await run('booking and quiz keep submit errors separate from captcha', async () => {
    const booking = readFileSync('src/components/ui/BookingModal.tsx', 'utf8');
    const quiz = readFileSync('src/components/ui/QuizModal.tsx', 'utf8');
    const about = readFileSync('src/components/sections/About.tsx', 'utf8');
    assert(booking.includes('setSubmitError'), 'booking missing submit error');
    assert(booking.includes('setCaptchaError'), 'booking missing captcha error');
    assert(
      booking.includes('classifyLeadSubmitFailure'),
      'booking missing classified errors',
    );
    assert(
      !booking.includes("if (status === 'error') setStatus('idle')"),
      'booking captcha success still clears submit error',
    );
    assert(
      !/onSuccess=\{\(token\) => \{[\s\S]*setValidationError\(null\)/.test(
        booking,
      ),
      'booking captcha success still clears validation',
    );
    assert(
      quiz.includes("t('errors.network')"),
      'quiz catch still shows raw exceptions',
    );
    assert(
      !quiz.includes('throw new Error(result.error'),
      'quiz still throws API error text',
    );
    assert(
      about.includes('classifyLeadSubmitFailure'),
      'quiz submit still returns raw API errors',
    );
    assert(
      !about.includes("String((body as { error?: unknown }).error"),
      'about still forwards API error text',
    );
  });

  await run('Turnstile onError then onSuccess keeps 429 and 503 submit errors', async () => {
    const booking = readFileSync('src/components/ui/BookingModal.tsx', 'utf8');
    const captchaMessage = 'Підтвердіть, що ви не робот.';
    const rateLimitError =
      'Забагато спроб. Зачекайте хвилину і спробуйте знову.';
    const unavailableError = 'Сервіс тимчасово недоступний. Спробуйте пізніше.';

    const applyTurnstile = (
      submitError: string,
      event: 'error' | 'success',
      captchaError: string | null,
    ) => ({
      submitError,
      captchaError: nextBookingCaptchaErrorAfterTurnstileEvent(
        event,
        captchaMessage,
        captchaError,
      ),
    });

    let rateState = { submitError: rateLimitError, captchaError: null as string | null };
    rateState = applyTurnstile(rateState.submitError, 'error', rateState.captchaError);
    assert(
      rateState.submitError === rateLimitError,
      'Turnstile onError cleared the 429 submit error',
    );
    assert(
      rateState.captchaError === captchaMessage,
      'Turnstile onError did not set captcha error',
    );
    rateState = applyTurnstile(
      rateState.submitError,
      'success',
      rateState.captchaError,
    );
    assert(
      rateState.submitError === rateLimitError,
      'Turnstile onSuccess cleared the 429 submit error',
    );
    assert(rateState.captchaError === null, 'Turnstile onSuccess kept captcha error');

    let unavailableState = {
      submitError: unavailableError,
      captchaError: null as string | null,
    };
    unavailableState = applyTurnstile(
      unavailableState.submitError,
      'error',
      unavailableState.captchaError,
    );
    unavailableState = applyTurnstile(
      unavailableState.submitError,
      'success',
      unavailableState.captchaError,
    );
    assert(
      unavailableState.submitError === unavailableError,
      'Turnstile refresh cleared the 503 submit error',
    );
    assert(
      unavailableState.captchaError === null,
      'Turnstile refresh kept captcha error after 503',
    );

    const turnstileStart = booking.indexOf('<Turnstile\n');
    const turnstileBlock = booking.slice(
      turnstileStart,
      booking.indexOf('options={{', turnstileStart),
    );
    assert(
      turnstileBlock.includes('nextBookingCaptchaErrorAfterTurnstileEvent'),
      'booking Turnstile handlers are not wired to captcha state',
    );
    assert(
      !turnstileBlock.includes('setSubmitError'),
      'booking Turnstile handlers still change submit error',
    );
    assert(
      !booking.includes('keepLeadSubmitErrorAfterCaptchaRefresh'),
      'booking still uses the unused captcha helper',
    );
  });

  await run('stale booking close timers cannot reset a new form session', async () => {
    const booking = readFileSync('src/components/ui/BookingModal.tsx', 'utf8');
    assert(
      booking.includes('shouldApplyBookingSessionTimer'),
      'booking timers are not session-guarded',
    );
    assert(
      booking.includes('successCloseTimerRef') &&
        booking.includes('resetTimerRef') &&
        booking.includes('clearBookingTimers'),
      'booking does not track and clear both close timers',
    );
    assert(
      !booking.includes('setTimeout(closeModal, 8000)'),
      'booking still schedules an unbound success close timer',
    );

    let currentSession = 1;
    let modalOpen = true;
    let formName = 'Сесія A';
    let idempotencyKey = 'key-a';
    let status: 'success' | 'idle' | 'error' = 'success';

    const applySuccessClose = (scheduledSession: number) => {
      if (!shouldApplyBookingSessionTimer(scheduledSession, currentSession)) {
        return;
      }
      modalOpen = false;
    };
    const applyReset = (scheduledSession: number) => {
      if (!shouldApplyBookingSessionTimer(scheduledSession, currentSession)) {
        return;
      }
      formName = '';
      idempotencyKey = 'key-reset';
      status = 'idle';
    };

    const successSession = currentSession;
    modalOpen = false;
    const resetSession = currentSession;
    currentSession += 1;
    modalOpen = true;
    formName = 'Сесія B';
    idempotencyKey = 'key-b';
    status = 'idle';

    applySuccessClose(successSession);
    applyReset(resetSession);
    assert(modalOpen, 'stale success timer closed the new booking session');
    assert(formName === 'Сесія B', 'stale reset timer cleared the new form');
    assert(
      idempotencyKey === 'key-b',
      'stale reset timer replaced the new idempotency key',
    );

    status = 'error';
    applySuccessClose(successSession);
    applyReset(resetSession);
    assert(modalOpen, 'stale timer closed the booking form after 429');
    assert(formName === 'Сесія B', 'stale timer cleared form data after 429');
    assert(status === 'error', 'stale timer changed the new submit error state');

    const autoSession = currentSession;
    applySuccessClose(autoSession);
    assert(!modalOpen, 'current success timer did not close the booking modal');
    applyReset(autoSession);
    assert(formName === '', 'current reset timer did not clear the closed form');
  });

  await run('API returns stable codes for both 409 booking conflicts', async () => {
    const body = bookingBody();
    const first = await readJson(await publicPOST(leadRequest(nextIp(), body)));
    assert(first.id, 'conflict precondition');
    const conflict = await publicPOST(
      leadRequest(nextIp(), {
        ...body,
        name: 'Інше імʼя',
        captcha: `tok-${randomUUID()}`,
      }),
    );
    const conflictBody = await readJson(conflict);
    assert(conflict.status === 409, `conflict status ${conflict.status}`);
    assert(
      conflictBody.code === LEAD_CONFLICT_CODE,
      `conflict code ${conflictBody.code}`,
    );
    assert(!conflictBody.id, 'conflict leaked lead id');

    const pendingKey = randomUUID();
    const pendingBody = bookingBody({ idempotencyKey: pendingKey });
    await mongoose.connection
      .collection(LeadIdempotency.collection.name)
      .insertOne({
        _id: pendingKey,
        payloadHash: hashLeadPayload({
          name: pendingBody.name || '',
          contact: pendingBody.contact || '',
          selections: pendingBody.selections || [],
          type: pendingBody.type || '',
        }),
        claimId: randomUUID(),
        status: 'pending',
        leadId: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as never);
    const inProgress = await publicPOST(leadRequest(nextIp(), pendingBody));
    const inProgressBody = await readJson(inProgress);
    assert(
      inProgress.status === 409,
      `in progress status ${inProgress.status}`,
    );
    assert(
      inProgressBody.code === LEAD_IN_PROGRESS_CODE,
      `in progress code ${inProgressBody.code}`,
    );
    assert(!inProgressBody.id, 'in progress leaked lead id');
  });

  await run('invalid payload, captcha, and rate limit stay controlled', async () => {
    const invalid = await publicPOST(
      leadRequest(nextIp(), bookingBody({ contact: '1' })),
    );
    assert(invalid.status === 400, `invalid status ${invalid.status}`);

    const captcha = await publicPOST(
      leadRequest(nextIp(), bookingBody({ captcha: undefined })),
    );
    assert(captcha.status === 403, `captcha status ${captcha.status}`);

    const ip = nextIp();
    for (let i = 0; i < 3; i += 1) {
      const ok = await publicPOST(leadRequest(ip, bookingBody()));
      assert(ok.status === 200, `rate warmup ${ok.status}`);
    }
    const limited = await publicPOST(leadRequest(ip, bookingBody()));
    assert(limited.status === 429, `rate status ${limited.status}`);
    assert((await Lead.countDocuments()) === 3, 'rate limit created extra leads');
  });

  await run('lost response after save replays one lead and one notice', async () => {
    turnstileAlwaysOk = true;
    const body = bookingBody();
    const beforeTg = telegramCalls.length;
    const first = await publicPOST(leadRequest(nextIp(), body));
    const firstBody = await readJson(first);
    const replay = await publicPOST(
      leadRequest(nextIp(), {
        ...body,
        captcha: `tok-${randomUUID()}`,
      }),
    );
    const replayBody = await readJson(replay);
    assert(firstBody.id, 'lost response first id');
    assert(
      replay.status === 200 && replayBody.id === firstBody.id,
      'lost response replay',
    );
    assert(replayBody.replayed === true, 'lost response replay flag');
    assert((await Lead.countDocuments()) === 1, 'lost response duplicate lead');
    const leadMsgs = telegramCalls.filter((c) => c.text.includes('НОВА ЗАЯВКА'));
    const agentMsgs = telegramCalls.filter((c) =>
      c.text.includes('Асистент CRM'),
    );
    assert(leadMsgs.length === 1, `lost response lead notices ${leadMsgs.length}`);
    assert(
      agentMsgs.length === 1,
      `lost response agent notices ${agentMsgs.length}`,
    );
    assert(
      telegramCalls.length - beforeTg === 2,
      `lost response telegram ${telegramCalls.length - beforeTg}`,
    );
  });

  await run('server failure after a valid request stays a 500', async () => {
    createLeadTestHooks.beforeSave = async () => {
      throw new Error('forced-save-failure');
    };
    const failed = await publicPOST(leadRequest(nextIp(), bookingBody()));
    const failedBody = await readJson(failed);
    assert(failed.status === 500, `server status ${failed.status}`);
    assert(!failedBody.id, 'server failure leaked lead id');
    assert(
      !String(failedBody.error || '').includes('forced-save-failure'),
      'server failure leaked internal error',
    );
  });

  await run('successful booking after a rejected attempt keeps one lead', async () => {
    const failed = await publicPOST(
      leadRequest(nextIp(), bookingBody({ captcha: undefined })),
    );
    assert(failed.status === 403, `pre-success captcha ${failed.status}`);
    const body = bookingBody();
    const saved = await readJson(await publicPOST(leadRequest(nextIp(), body)));
    assert(saved.id, 'success after error missing id');
    assert((await Lead.countDocuments()) === 1, 'success after error duplicate');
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
