/**
 * Isolated VS-02 regression: in-memory MongoDB + mock Telegram.
 * Does not use production Mongo, Atlas, Vercel, or real Telegram.
 */
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';

type TelegramMode =
  | 'ok'
  | '401'
  | '429'
  | '500'
  | 'timeout'
  | 'partial'
  | 'recover';

let telegramMode: TelegramMode = 'ok';
let telegramCalls: { text: string }[] = [];
let recoverAfter = 0;
let leadSendCount = 0;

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
      return jsonResponse(200, { success: true });
    }

    if (url.includes('api.groq.com')) {
      return jsonResponse(401, { error: { message: 'mock' } });
    }

    if (url.includes('api.telegram.org')) {
      const body = JSON.parse(String(init?.body || '{}')) as { text?: string };
      const text = body.text || '';
      telegramCalls.push({ text });

      if (text.includes('НОВА ЗАЯВКА')) leadSendCount += 1;

      if (telegramMode === 'timeout') {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      }

      if (telegramMode === '401') {
        return jsonResponse(401, {
          ok: false,
          error_code: 401,
          description: 'Unauthorized',
        });
      }

      if (telegramMode === '429') {
        return jsonResponse(429, {
          ok: false,
          error_code: 429,
          description: 'Too Many Requests',
          parameters: { retry_after: 0 },
        });
      }

      if (telegramMode === '500') {
        return jsonResponse(500, {
          ok: false,
          error_code: 500,
          description: 'Internal Server Error',
        });
      }

      if (telegramMode === 'partial' && text.includes('Асистент CRM')) {
        return jsonResponse(500, {
          ok: false,
          error_code: 500,
          description: 'Internal Server Error',
        });
      }

      if (telegramMode === 'recover') {
        recoverAfter += 1;
        if (recoverAfter <= 2) {
          return jsonResponse(500, {
            ok: false,
            error_code: 500,
            description: 'Internal Server Error',
          });
        }
      }

      return jsonResponse(200, {
        ok: true,
        result: { message_id: telegramCalls.length },
      });
    }

    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;
}

function leadRequest(ip: string) {
  return new Request('http://localhost/api/leads', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-forwarded-for': ip,
    },
    body: JSON.stringify({
      name: 'Test Client',
      contact: '+380000000000',
      experience: 'none',
      selections: ['test'],
      type: 'Quiz',
      captcha: 'ok',
    }),
  });
}

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

async function main() {
  const mongod = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongod.getUri();
  process.env.TELEGRAM_BOT_TOKEN = 'test-token';
  process.env.TELEGRAM_CHAT_ID = '1000';
  process.env.TURNSTILE_SECRET_KEY = 'test-turnstile';
  process.env.TELEGRAM_TIMEOUT_MS = '40';
  process.env.GROQ_API_KEY = 'test-dummy-key';

  installFetchMock();

  const { createPublicLead } = await import('../src/lib/create-lead');
  const {
    deliverLeadNotifications,
    resendLeadNotifications,
    retryPendingLeadNotifications,
    emptyNotifyPart,
  } = await import('../src/lib/lead-notify');
  const { sendMasterDigestTelegram } = await import('../src/lib/reminders');
  const { evaluateMonitorAndNotify, getHealthSnapshot } =
    await import('../src/lib/monitor');
  const Lead = (await import('../src/models/Lead')).default;
  const AppSettings = (await import('../src/models/AppSettings')).default;
  const connectToDatabase = (await import('../src/lib/mongodb')).default;
  await connectToDatabase();

  const results: { name: string; ok: boolean; detail?: string }[] = [];

  async function run(name: string, fn: () => Promise<void>) {
    telegramCalls = [];
    leadSendCount = 0;
    recoverAfter = 0;
    telegramMode = 'ok';
    await Lead.deleteMany({});
    await AppSettings.deleteMany({});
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

  await run('successful delivery', async () => {
    telegramMode = 'ok';
    const res = await createPublicLead(leadRequest('10.0.0.1'));
    const body = (await res.json()) as { success?: boolean; id?: string };
    assert(body.success === true && body.id, 'client success response');
    const lead = await Lead.findById(body.id).lean();
    assert(lead?.notify?.lead?.status === 'sent', 'lead part sent');
    assert(lead?.notify?.agent?.status === 'sent', 'agent part sent');
    const leadMsgs = telegramCalls.filter((c) => c.text.includes('НОВА ЗАЯВКА'));
    const agentMsgs = telegramCalls.filter((c) => c.text.includes('Асистент CRM'));
    assert(leadMsgs.length === 1, 'one lead telegram');
    assert(agentMsgs.length === 1, 'one agent telegram');
  });

  await run('telegram 401', async () => {
    telegramMode = '401';
    const res = await createPublicLead(leadRequest('10.0.0.2'));
    const body = (await res.json()) as { success?: boolean; id?: string };
    assert(body.success === true, 'lead saved despite 401');
    const lead = await Lead.findById(body.id).lean();
    assert(lead?.notify?.lead?.status === 'failed', 'lead failed');
    assert(lead?.notify?.lead?.lastKind === 'unauthorized', 'unauthorized kind');
    assert(lead?.notify?.lead?.retryable === false, '401 not retryable');
    const before = telegramCalls.length;
    await retryPendingLeadNotifications();
    const afterLead = await Lead.findById(body.id).lean();
    assert(afterLead?.notify?.lead?.status === 'failed', '401 not auto-retried');
    assert(
      telegramCalls.filter((c) => c.text.includes('НОВА ЗАЯВКА')).length === 1,
      'no extra lead send after 401',
    );
    assert(before >= 1, 'initial attempts recorded');
  });

  await run('telegram 429', async () => {
    telegramMode = '429';
    const res = await createPublicLead(leadRequest('10.0.0.3'));
    const body = (await res.json()) as { success?: boolean; id?: string };
    assert(body.success === true, 'lead saved despite 429');
    const lead = await Lead.findById(body.id).lean();
    assert(lead?.notify?.lead?.status === 'failed', '429 ends failed');
    assert(lead?.notify?.lead?.retryable === true, '429 retryable');
    const leadAttempts = telegramCalls.filter((c) =>
      c.text.includes('НОВА ЗАЯВКА'),
    ).length;
    assert(leadAttempts === 3, `429 retried in request, got ${leadAttempts}`);
  });

  await run('telegram 500', async () => {
    telegramMode = '500';
    const res = await createPublicLead(leadRequest('10.0.0.4'));
    const body = (await res.json()) as { success?: boolean; id?: string };
    const lead = await Lead.findById(body.id).lean();
    assert(body.success === true, 'lead saved despite 500');
    assert(lead?.notify?.lead?.status === 'failed', '500 failed');
    assert(lead?.notify?.lead?.retryable === true, '500 retryable');
  });

  await run('network timeout is uncertain and not blindly retried', async () => {
    telegramMode = 'timeout';
    const res = await createPublicLead(leadRequest('10.0.0.5'));
    const body = (await res.json()) as { success?: boolean; id?: string };
    const lead = await Lead.findById(body.id).lean();
    assert(body.success === true, 'lead saved despite timeout');
    assert(lead?.notify?.lead?.status === 'unknown', 'timeout unknown');
    const leadAttempts = telegramCalls.filter((c) =>
      c.text.includes('НОВА ЗАЯВКА'),
    ).length;
    assert(leadAttempts === 1, `timeout not retried, got ${leadAttempts}`);
    await retryPendingLeadNotifications();
    const after = await Lead.findById(body.id).lean();
    assert(after?.notify?.lead?.status === 'unknown', 'unknown not auto-retried');
  });

  await run('recovery after failure', async () => {
    telegramMode = '500';
    const res = await createPublicLead(leadRequest('10.0.0.6'));
    const body = (await res.json()) as { id?: string };
    telegramMode = 'ok';
    telegramCalls = [];
    await retryPendingLeadNotifications();
    const lead = await Lead.findById(body.id).lean();
    assert(lead?.notify?.lead?.status === 'sent', 'lead recovered');
    assert(lead?.notify?.agent?.status === 'sent', 'agent recovered');
  });

  await run('partial delivery of two messages', async () => {
    telegramMode = 'partial';
    const res = await createPublicLead(leadRequest('10.0.0.7'));
    const body = (await res.json()) as { id?: string };
    const lead = await Lead.findById(body.id).lean();
    assert(lead?.notify?.lead?.status === 'sent', 'lead part sent');
    assert(lead?.notify?.agent?.status === 'failed', 'agent part failed');

    telegramMode = 'ok';
    telegramCalls = [];
    await resendLeadNotifications(String(body.id));
    const after = await Lead.findById(body.id).lean();
    assert(after?.notify?.lead?.status === 'sent', 'lead stays sent');
    assert(after?.notify?.agent?.status === 'sent', 'agent resent');
    assert(
      telegramCalls.filter((c) => c.text.includes('НОВА ЗАЯВКА')).length === 0,
      'successful part not resent',
    );
    assert(
      telegramCalls.filter((c) => c.text.includes('Асистент CRM')).length === 1,
      'only failed part resent',
    );
  });

  await run('parallel retries do not double-send', async () => {
    const created = await Lead.create({
      name: 'Parallel',
      contact: '12345',
      notifyLeadText: 'НОВА ЗАЯВКА parallel',
      notifyAgentText: 'Асистент CRM parallel',
      notify: { lead: emptyNotifyPart(), agent: emptyNotifyPart() },
    });
    telegramMode = 'ok';
    telegramCalls = [];
    await Promise.all([
      deliverLeadNotifications(String(created._id)),
      deliverLeadNotifications(String(created._id)),
      deliverLeadNotifications(String(created._id)),
    ]);
    const leadMsgs = telegramCalls.filter((c) =>
      c.text.includes('НОВА ЗАЯВКА'),
    ).length;
    const agentMsgs = telegramCalls.filter((c) =>
      c.text.includes('Асистент CRM'),
    ).length;
    assert(leadMsgs === 1, `parallel lead sends ${leadMsgs}`);
    assert(agentMsgs === 1, `parallel agent sends ${agentMsgs}`);
  });

  await run('repeated manual send does not resend delivered part', async () => {
    telegramMode = 'ok';
    const res = await createPublicLead(leadRequest('10.0.0.8'));
    const body = (await res.json()) as { id?: string };
    telegramCalls = [];
    await resendLeadNotifications(String(body.id));
    await resendLeadNotifications(String(body.id));
    assert(telegramCalls.length === 0, 'manual resend skipped sent parts');
  });

  await run('process stop between save and send', async () => {
    const created = await Lead.create({
      name: 'Stopped',
      contact: '12345',
      notifyLeadText: 'НОВА ЗАЯВКА stopped',
      notifyAgentText: 'Асистент CRM stopped',
      notify: { lead: emptyNotifyPart(), agent: emptyNotifyPart() },
    });
    const pending = await Lead.findById(created._id).lean();
    assert(pending?.notify?.lead?.status === 'pending', 'saved pending');
    telegramCalls = [];
    await retryPendingLeadNotifications();
    const after = await Lead.findById(created._id).lean();
    assert(after?.notify?.lead?.status === 'sent', 'pending recovered');
    assert(after?.notify?.agent?.status === 'sent', 'agent recovered');
  });

  await run('old leads are not auto-resent', async () => {
    await Lead.create({
      name: 'Legacy',
      contact: '12345',
      status: 'Новий',
    });
    telegramCalls = [];
    await retryPendingLeadNotifications();
    assert(telegramCalls.length === 0, 'legacy lead not sent');
  });

  await run('digest failure and recovery', async () => {
    telegramMode = '500';
    const failed = await sendMasterDigestTelegram();
    assert(failed.ok === false, 'digest failed');
    let settings = await AppSettings.findOne({ key: 'default' }).lean();
    assert(settings?.digestLastStatus === 'failed', 'digest failure stored');
    let health = await getHealthSnapshot();
    assert(health.digest === 'failed' && health.ok === false, 'health degraded');

    telegramMode = 'ok';
    const recovered = await sendMasterDigestTelegram();
    assert(recovered.ok === true, 'digest recovered');
    settings = await AppSettings.findOne({ key: 'default' }).lean();
    assert(settings?.digestLastStatus === 'ok', 'digest ok stored');
    health = await getHealthSnapshot();
    assert(health.digest === 'ok', 'health digest ok');
  });

  await run('repeated identical alerts are suppressed', async () => {
    telegramMode = '500';
    const res = await createPublicLead(leadRequest('10.0.0.9'));
    await res.json();
    await AppSettings.updateOne(
      { key: 'default' },
      {
        $set: {
          monitorState: 'ok',
          monitorFingerprint: 'ok',
          monitorLastAlertKey: 'ok',
        },
      },
      { upsert: true },
    );
    telegramCalls = [];
    telegramMode = 'ok';
    await evaluateMonitorAndNotify();
    const firstAlerts = telegramCalls.filter((c) =>
      c.text.includes('збій сповіщень'),
    ).length;
    telegramCalls = [];
    await evaluateMonitorAndNotify();
    const secondAlerts = telegramCalls.filter((c) =>
      c.text.includes('збій сповіщень'),
    ).length;
    assert(firstAlerts === 1, `first alert sent, got ${firstAlerts}`);
    assert(secondAlerts === 0, 'duplicate alert suppressed');
  });

  await run('stale sending lock becomes unknown without auto retry', async () => {
    const created = await Lead.create({
      name: 'Frozen',
      contact: '12345',
      notifyLeadText: 'НОВА ЗАЯВКА frozen',
      notifyAgentText: 'Асистент CRM frozen',
      notify: {
        lead: {
          ...emptyNotifyPart(),
          status: 'sending',
          lockUntil: new Date(Date.now() - 1000),
        },
        agent: emptyNotifyPart(),
      },
    });
    telegramCalls = [];
    await retryPendingLeadNotifications();
    const after = await Lead.findById(created._id).lean();
    assert(after?.notify?.lead?.status === 'unknown', 'frozen send unknown');
    assert(
      telegramCalls.filter((c) => c.text.includes('НОВА ЗАЯВКА')).length === 0,
      'uncertain frozen send not retried',
    );
    assert(after?.notify?.agent?.status === 'sent', 'other pending part sent');
  });

  await mongoose.disconnect();
  await mongod.stop();

  const failed = results.filter((r) => !r.ok);
  console.log(
    JSON.stringify(
      {
        passed: results.filter((r) => r.ok).length,
        failed: failed.length,
        results,
      },
      null,
      2,
    ),
  );
  if (failed.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
