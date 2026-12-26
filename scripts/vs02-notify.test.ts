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
  | '429-long'
  | '500'
  | 'timeout'
  | 'partial'
  | 'recover';

let healthcheckStatus = 200;

let telegramMode: TelegramMode = 'ok';
let telegramCalls: { text: string }[] = [];
let recoverAfter = 0;
let telegramDelayMs = 0;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

    if (url.includes('hc-ping.test')) {
      return jsonResponse(healthcheckStatus, { ok: healthcheckStatus < 400 });
    }

    if (url.includes('api.telegram.org')) {
      const body = JSON.parse(String(init?.body || '{}')) as { text?: string };
      const text = body.text || '';
      telegramCalls.push({ text });
      if (telegramDelayMs > 0) {
        await sleep(telegramDelayMs);
      }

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

      if (telegramMode === '429-long') {
        return jsonResponse(429, {
          ok: false,
          error_code: 429,
          description: 'Too Many Requests',
          parameters: { retry_after: 30 },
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
  process.env.MONITOR_ALERT_COOLDOWN_MS = '40';

  installFetchMock();

  const { createPublicLead } = await import('../src/lib/create-lead');
  const {
    deliverLeadNotifications,
    deliverLeadPart,
    resendLeadNotifications,
    retryPendingLeadNotifications,
    resolveNotifyIncident,
    finishNotifyClaim,
    emptyNotifyPart,
  } = await import('../src/lib/lead-notify');
  const { sendMasterDigestTelegram } = await import('../src/lib/reminders');
  const {
    evaluateMonitorAndNotify,
    getHealthSnapshot,
    recordCronStart,
    recordCronFinish,
    pingHealthcheck,
    ALERT_MAX_FAILS,
  } = await import('../src/lib/monitor');
  const Lead = (await import('../src/models/Lead')).default;
  const AppSettings = (await import('../src/models/AppSettings')).default;
  const connectToDatabase = (await import('../src/lib/mongodb')).default;
  await connectToDatabase();

  const results: { name: string; ok: boolean; detail?: string }[] = [];

  async function run(name: string, fn: () => Promise<void>) {
    telegramCalls = [];
    recoverAfter = 0;
    telegramMode = 'ok';
    telegramDelayMs = 0;
    healthcheckStatus = 200;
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

  await run('F1 retry queue is not starved by permanent failures', async () => {
    for (let i = 0; i < 20; i++) {
      await Lead.create({
        name: `Old ${i}`,
        contact: '12345',
        status: 'Новий',
        createdAt: new Date(Date.now() - 60_000 - i),
        notifyLeadText: `НОВА ЗАЯВКА old ${i}`,
        notifyAgentText: `Асистент CRM old ${i}`,
        notify: {
          lead: {
            ...emptyNotifyPart(),
            status: 'failed',
            retryable: false,
            attempts: 1,
            lastKind: 'unauthorized',
          },
          agent: {
            ...emptyNotifyPart(),
            status: 'failed',
            retryable: true,
            attempts: 6,
            lastKind: 'server',
          },
        },
      });
    }
    const fresh = await Lead.create({
      name: 'Fresh',
      contact: '12345',
      status: 'Новий',
      createdAt: new Date(),
      notifyLeadText: 'НОВА ЗАЯВКА fresh',
      notifyAgentText: 'Асистент CRM fresh',
      notify: { lead: emptyNotifyPart(), agent: emptyNotifyPart() },
    });
    telegramCalls = [];
    await retryPendingLeadNotifications();
    const after = await Lead.findById(fresh._id).lean();
    assert(after?.notify?.lead?.status === 'sent', 'fresh lead processed');
    assert(after?.notify?.agent?.status === 'sent', 'fresh agent processed');
  });

  await run('F2 stale worker cannot overwrite a newer claim', async () => {
    const created = await Lead.create({
      name: 'Claim',
      contact: '12345',
      notifyLeadText: 'НОВА ЗАЯВКА claim',
      notifyAgentText: 'Асистент CRM claim',
      notify: {
        lead: {
          ...emptyNotifyPart(),
          status: 'sending',
          claimId: 'new-claim',
          lockUntil: new Date(Date.now() + 30_000),
        },
        agent: { ...emptyNotifyPart(), status: 'sent', sentAt: new Date() },
      },
    });
    const stale = await finishNotifyClaim(String(created._id), 'lead', 'old-claim', {
      status: 'failed',
      lastKind: 'server',
      lastError: 'server',
      retryable: true,
    });
    assert(stale === false, 'stale finish ignored');
    const after = await Lead.findById(created._id).lean();
    assert(after?.notify?.lead?.status === 'sending', 'new claim stays sending');
    assert(after?.notify?.lead?.claimId === 'new-claim', 'new claim id kept');
  });

  await run('F2 stale worker cannot overwrite sent', async () => {
    const created = await Lead.create({
      name: 'Sent',
      contact: '12345',
      notifyLeadText: 'НОВА ЗАЯВКА sent',
      notifyAgentText: 'Асистент CRM sent',
      notify: {
        lead: {
          ...emptyNotifyPart(),
          status: 'sent',
          claimId: null,
          sentAt: new Date(),
        },
        agent: { ...emptyNotifyPart(), status: 'sent', sentAt: new Date() },
      },
    });
    const stale = await finishNotifyClaim(String(created._id), 'lead', 'old-claim', {
      status: 'failed',
      lastKind: 'server',
      lastError: 'server',
      retryable: true,
    });
    assert(stale === false, 'stale finish ignored after sent');
    const after = await Lead.findById(created._id).lean();
    assert(after?.notify?.lead?.status === 'sent', 'sent preserved');
  });

  await run('F2 concurrent manual and auto send once', async () => {
    const created = await Lead.create({
      name: 'Race',
      contact: '12345',
      status: 'Новий',
      notifyLeadText: 'НОВА ЗАЯВКА race',
      notifyAgentText: 'Асистент CRM race',
      notify: { lead: emptyNotifyPart(), agent: emptyNotifyPart() },
    });
    telegramCalls = [];
    await Promise.all([
      deliverLeadPart(String(created._id), 'lead', 'auto'),
      deliverLeadPart(String(created._id), 'lead', 'manual'),
    ]);
    const leadMsgs = telegramCalls.filter((c) =>
      c.text.includes('НОВА ЗАЯВКА race'),
    ).length;
    assert(leadMsgs === 1, `concurrent lead sends ${leadMsgs}`);
  });

  await run('F2 unknown requires explicit confirmation', async () => {
    const created = await Lead.create({
      name: 'Unknown',
      contact: '12345',
      notifyLeadText: 'НОВА ЗАЯВКА unknown',
      notifyAgentText: 'Асистент CRM unknown',
      notify: {
        lead: { ...emptyNotifyPart(), status: 'unknown', lastKind: 'timeout' },
        agent: { ...emptyNotifyPart(), status: 'sent', sentAt: new Date() },
      },
    });
    telegramCalls = [];
    const blocked = await resendLeadNotifications(String(created._id));
    assert(blocked.lead?.skipped === 'confirm_required', 'unknown blocked');
    assert(
      telegramCalls.filter((c) => c.text.includes('НОВА ЗАЯВКА')).length === 0,
      'no send without confirm',
    );
    telegramMode = 'ok';
    await resendLeadNotifications(String(created._id), undefined, {
      confirmDuplicateRisk: true,
    });
    const after = await Lead.findById(created._id).lean();
    assert(after?.notify?.lead?.status === 'sent', 'confirmed unknown resent');
  });

  await run('F2 retry_after longer than budget is deferred', async () => {
    telegramMode = '429-long';
    const res = await createPublicLead(leadRequest('10.0.0.10'));
    const body = (await res.json()) as { id?: string };
    const lead = await Lead.findById(body.id).lean();
    const leadAttempts = telegramCalls.filter((c) =>
      c.text.includes('НОВА ЗАЯВКА'),
    ).length;
    assert(leadAttempts === 1, `no early retry, got ${leadAttempts}`);
    assert(lead?.notify?.lead?.status === 'failed', 'deferred failed');
    assert(lead?.notify?.lead?.nextRetryAt, 'nextRetryAt stored');
    telegramCalls = [];
    await retryPendingLeadNotifications();
    assert(
      telegramCalls.filter((c) => c.text.includes('НОВА ЗАЯВКА')).length === 0,
      'retry waits for nextRetryAt',
    );
  });

  await run('F3 busy-sync failure marks health 503', async () => {
    await AppSettings.create({
      key: 'default',
      personalIcsUrl: 'https://example.test/calendar.ics',
      monitorArmedAt: new Date(),
    });
    await recordCronStart('busySync');
    await recordCronFinish('busySync', { ok: false, error: 'sync_failed' });
    const health = await getHealthSnapshot();
    assert(health.busySyncCron === 'failed', 'busy-sync failed');
    assert(health.ok === false, 'health degraded after busy-sync 502');
  });

  await run('F3 hung cron is unhealthy', async () => {
    await AppSettings.create({
      key: 'default',
      monitorArmedAt: new Date(),
      remindersCronStartedAt: new Date(Date.now() - 20 * 60 * 1000),
      remindersCronLastAttemptAt: new Date(Date.now() - 20 * 60 * 1000),
      remindersCronLastResult: 'running',
    });
    const health = await getHealthSnapshot();
    assert(health.remindersCron === 'hung', 'hung cron detected');
    assert(health.ok === false, 'hung cron is 503');
  });

  await run('F3 cron crash after start is visible', async () => {
    await recordCronStart('reminders');
    await recordCronFinish('reminders', { ok: false, error: 'cron_failed' });
    const health = await getHealthSnapshot();
    assert(health.remindersCron === 'failed', 'crash recorded as failed');
    assert(health.ok === false, 'health 503 after crash');
  });

  await run('F3 missing first heartbeat after initial wait', async () => {
    await AppSettings.create({
      key: 'default',
      monitorArmedAt: new Date(Date.now() - 40 * 60 * 60 * 1000),
    });
    const health = await getHealthSnapshot();
    assert(health.remindersCron === 'missing', 'first heartbeat missing');
    assert(health.ok === false, 'health 503 without first run');
  });

  await run('F3 health recovers after successful cron', async () => {
    await recordCronStart('reminders');
    await recordCronFinish('reminders', { ok: false, error: 'cron_failed' });
    let health = await getHealthSnapshot();
    assert(health.ok === false, 'failed before recovery');
    await recordCronStart('reminders');
    await recordCronFinish('reminders', { ok: true });
    health = await getHealthSnapshot();
    assert(health.remindersCron === 'ok', 'cron recovered');
    assert(health.ok === true, 'health recovered');
  });

  await run('F3 healthcheck HTTP 500 is a failed ping', async () => {
    process.env.HEALTHCHECKS_REMINDERS_URL = 'https://hc-ping.test/uuid';
    healthcheckStatus = 500;
    const ping = await pingHealthcheck('HEALTHCHECKS_REMINDERS_URL', true);
    assert(ping.ok === false, 'healthcheck 500 not treated as success');
    delete process.env.HEALTHCHECKS_REMINDERS_URL;
  });

  await run('F4 resolved incident restores health', async () => {
    telegramMode = '500';
    const res = await createPublicLead(leadRequest('10.0.0.11'));
    const body = (await res.json()) as { id?: string };
    let health = await getHealthSnapshot();
    assert(health.ok === false, 'failed delivery degrades health');
    await Lead.updateOne(
      { _id: body.id },
      { $set: { status: 'Конвертовано' } },
    );
    await resolveNotifyIncident(String(body.id));
    const lead = await Lead.findById(body.id).lean();
    assert(lead?.notify?.lead?.status === 'failed', 'factual failed kept');
    assert(lead?.notifyResolvedAt, 'incident closed');
    health = await getHealthSnapshot();
    assert(health.failedCount === 0, 'resolved incident not counted');
    assert(health.ok === true, 'health restored');
    telegramCalls = [];
    telegramMode = 'ok';
    await retryPendingLeadNotifications();
    assert(telegramCalls.length === 0, 'processed lead not auto-sent');
  });

  await run('F5 parallel alerts send once', async () => {
    telegramMode = '500';
    const res = await createPublicLead(leadRequest('10.0.0.12'));
    await res.json();
    await AppSettings.updateOne(
      { key: 'default' },
      {
        $set: {
          monitorState: 'ok',
          monitorFingerprint: 'ok',
          monitorLastAlertKey: 'ok',
          monitorAlertFailCount: 0,
          monitorLastAlertAttemptAt: null,
        },
      },
    );
    telegramCalls = [];
    telegramMode = 'ok';
    await Promise.all([
      evaluateMonitorAndNotify(),
      evaluateMonitorAndNotify(),
      evaluateMonitorAndNotify(),
    ]);
    const alerts = telegramCalls.filter((c) =>
      c.text.includes('збій сповіщень'),
    ).length;
    assert(alerts === 1, `parallel alerts ${alerts}`);
  });

  await run('F5 failed alert is not treated as delivered', async () => {
    telegramMode = '500';
    const res = await createPublicLead(leadRequest('10.0.0.13'));
    await res.json();
    await AppSettings.updateOne(
      { key: 'default' },
      {
        $set: {
          monitorLastAlertKey: 'ok',
          monitorFingerprint: 'ok',
          monitorAlertFailCount: 0,
          monitorLastAlertAttemptAt: null,
        },
      },
    );
    telegramMode = '500';
    await evaluateMonitorAndNotify();
    let settings = await AppSettings.findOne({ key: 'default' }).lean();
    assert(settings?.monitorLastAlertKey === 'ok', 'failed alert not stored as delivered');
    telegramMode = 'ok';
    telegramCalls = [];
    await new Promise((resolve) => setTimeout(resolve, 50));
    await evaluateMonitorAndNotify();
    const alerts = telegramCalls.filter((c) =>
      c.text.includes('збій сповіщень'),
    ).length;
    assert(alerts === 1, 'alert retried after channel recovery');
    settings = await AppSettings.findOne({ key: 'default' }).lean();
    assert(
      settings?.monitorLastAlertKey && settings.monitorLastAlertKey !== 'ok',
      'successful retry stored',
    );
  });

  await run('R1 manual resend waits for retry_after', async () => {
    telegramMode = '429-long';
    const res = await createPublicLead(leadRequest('10.0.0.21'));
    const body = (await res.json()) as { id?: string };
    const before = telegramCalls.filter((c) =>
      c.text.includes('НОВА ЗАЯВКА'),
    ).length;
    assert(before === 1, `initial 429 send, got ${before}`);
    await sleep(5000);
    telegramCalls = [];
    const manual = await resendLeadNotifications(String(body.id));
    assert(manual.lead?.skipped === 'retry_wait', 'manual blocked by retry_after');
    assert(
      (manual.lead?.retryWaitMs || 0) > 0,
      'remaining wait returned',
    );
    assert(
      telegramCalls.filter((c) => c.text.includes('НОВА ЗАЯВКА')).length === 0,
      'no telegram during retry_after',
    );
  });

  await run('R1 manual resend works after retry_after', async () => {
    const created = await Lead.create({
      name: 'Wait',
      contact: '12345',
      status: 'Новий',
      notifyLeadText: 'НОВА ЗАЯВКА wait',
      notifyAgentText: 'Асистент CRM wait',
      notify: {
        lead: {
          ...emptyNotifyPart(),
          status: 'failed',
          retryable: true,
          attempts: 1,
          lastKind: 'rate_limit',
          nextRetryAt: new Date(Date.now() - 1000),
        },
        agent: { ...emptyNotifyPart(), status: 'sent', sentAt: new Date() },
      },
    });
    telegramCalls = [];
    telegramMode = 'ok';
    const manual = await resendLeadNotifications(String(created._id));
    assert(manual.lead?.ok === true, 'manual allowed after retry_after');
    const after = await Lead.findById(created._id).lean();
    assert(after?.notify?.lead?.status === 'sent', 'lead sent after wait');
  });

  await run('R1 manual resend skips closed lead', async () => {
    const created = await Lead.create({
      name: 'Closed',
      contact: '12345',
      status: 'Новий',
      notifyLeadText: 'НОВА ЗАЯВКА closed',
      notifyAgentText: 'Асистент CRM closed',
      notify: {
        lead: {
          ...emptyNotifyPart(),
          status: 'failed',
          retryable: true,
          attempts: 1,
        },
        agent: { ...emptyNotifyPart(), status: 'sent', sentAt: new Date() },
      },
    });
    await resolveNotifyIncident(String(created._id));
    telegramCalls = [];
    const manual = await resendLeadNotifications(String(created._id));
    assert(manual.lead?.skipped === 'resolved', 'closed lead skipped');
    assert(telegramCalls.length === 0, 'closed lead not sent');

    const processed = await Lead.create({
      name: 'Processed',
      contact: '12345',
      status: 'Конвертовано',
      notifyLeadText: 'НОВА ЗАЯВКА processed',
      notifyAgentText: 'Асистент CRM processed',
      notify: {
        lead: {
          ...emptyNotifyPart(),
          status: 'failed',
          retryable: true,
          attempts: 1,
        },
        agent: { ...emptyNotifyPart(), status: 'sent', sentAt: new Date() },
      },
    });
    telegramCalls = [];
    const processedManual = await resendLeadNotifications(String(processed._id));
    assert(processedManual.lead?.skipped === 'closed', 'processed lead skipped');
    assert(telegramCalls.length === 0, 'processed lead not sent');
  });

  await run('R2 max failed alerts stop after limit', async () => {
    telegramMode = '500';
    const res = await createPublicLead(leadRequest('10.0.0.22'));
    await res.json();
    await AppSettings.updateOne(
      { key: 'default' },
      {
        $set: {
          monitorLastAlertKey: 'ok',
          monitorFingerprint: 'ok',
          monitorAlertFailCount: 0,
          monitorLastAlertAttemptAt: null,
        },
      },
    );
    telegramMode = '500';
    for (let i = 0; i < ALERT_MAX_FAILS; i++) {
      await evaluateMonitorAndNotify();
      await sleep(50);
    }
    let settings = await AppSettings.findOne({ key: 'default' }).lean();
    assert(
      settings?.monitorAlertFailCount === ALERT_MAX_FAILS,
      `fail count ${settings?.monitorAlertFailCount}`,
    );
    telegramCalls = [];
    await sleep(50);
    const blocked = await evaluateMonitorAndNotify();
    const alerts = telegramCalls.filter((c) =>
      c.text.includes('збій сповіщень'),
    ).length;
    assert(alerts === 0, `no alert after max fails, got ${alerts}`);
    assert(blocked.skipped === 'max_fails', 'max fails skip');
    settings = await AppSettings.findOne({ key: 'default' }).lean();
    assert(
      settings?.monitorLastAlertKey === 'ok',
      'failed alerts still not stored as delivered',
    );
  });

  await run('R2 recovery and new incident reset alert retries', async () => {
    telegramMode = '500';
    const res = await createPublicLead(leadRequest('10.0.0.23'));
    const body = (await res.json()) as { id?: string };
    await AppSettings.updateOne(
      { key: 'default' },
      {
        $set: {
          monitorLastAlertKey: 'degraded',
          monitorFingerprint: 'db1|pending|disabled|pending|degraded',
          monitorAlertFailCount: ALERT_MAX_FAILS,
          monitorLastAlertAttemptAt: new Date(Date.now() - 1000),
        },
      },
    );
    await Lead.updateOne(
      { _id: body.id },
      {
        $set: {
          'notify.lead.status': 'sent',
          'notify.agent.status': 'sent',
        },
      },
    );
    telegramMode = 'ok';
    telegramCalls = [];
    await evaluateMonitorAndNotify();
    let settings = await AppSettings.findOne({ key: 'default' }).lean();
    assert(settings?.monitorAlertFailCount === 0, 'fail count reset on recovery');
    const recoveries = telegramCalls.filter((c) =>
      c.text.includes('знову працюють'),
    ).length;
    assert(recoveries === 1, `recovery sent, got ${recoveries}`);

    telegramMode = '500';
    const next = await createPublicLead(leadRequest('10.0.0.24'));
    await next.json();
    await AppSettings.updateOne(
      { key: 'default' },
      {
        $set: {
          monitorLastAlertKey: 'ok',
          monitorFingerprint: 'ok',
          monitorAlertFailCount: ALERT_MAX_FAILS,
          monitorLastAlertAttemptAt: new Date(Date.now() - 1000),
        },
      },
    );
    telegramMode = 'ok';
    telegramCalls = [];
    await evaluateMonitorAndNotify();
    settings = await AppSettings.findOne({ key: 'default' }).lean();
    const alerts = telegramCalls.filter((c) =>
      c.text.includes('збій сповіщень'),
    ).length;
    assert(alerts === 1, `new incident alerted, got ${alerts}`);
    assert(
      settings?.monitorLastAlertKey && settings.monitorLastAlertKey !== 'ok',
      'new incident stored',
    );
  });

  await run('R2 stale alert worker cannot overwrite new claim', async () => {
    telegramMode = '500';
    const res = await createPublicLead(leadRequest('10.0.0.25'));
    await res.json();
    await AppSettings.updateOne(
      { key: 'default' },
      {
        $set: {
          monitorLastAlertKey: 'ok',
          monitorFingerprint: 'ok',
          monitorAlertFailCount: 0,
          monitorLastAlertAttemptAt: null,
        },
      },
    );
    telegramMode = 'ok';
    telegramDelayMs = 250;
    const stale = evaluateMonitorAndNotify();
    const claimDeadline = Date.now() + 5_000;
    let claimed = false;
    while (Date.now() < claimDeadline) {
      const current = await AppSettings.findOne({ key: 'default' }).lean();
      if (current?.monitorAlertClaimId) {
        claimed = true;
        break;
      }
      await sleep(10);
    }
    assert(claimed, 'stale worker claimed alert lock');
    await AppSettings.updateOne(
      { key: 'default' },
      { $set: { monitorAlertLockUntil: new Date(Date.now() - 1000) } },
    );
    telegramDelayMs = 0;
    telegramCalls = [];
    const fresh = await evaluateMonitorAndNotify();
    const afterFresh = await AppSettings.findOne({ key: 'default' }).lean();
    await stale;
    const afterStale = await AppSettings.findOne({ key: 'default' }).lean();
    assert(fresh.alerted === true, 'fresh worker alerted');
    assert(
      afterFresh?.monitorLastAlertKey && afterFresh.monitorLastAlertKey !== 'ok',
      'fresh worker stored delivery',
    );
    assert(
      afterStale?.monitorLastAlertKey === afterFresh?.monitorLastAlertKey,
      'stale worker kept fresh delivery key',
    );
    assert(
      afterStale?.monitorAlertFailCount === afterFresh?.monitorAlertFailCount,
      'stale worker kept fail count',
    );
  });

  await run('recovery fail then same incident alerts again', async () => {
    telegramMode = '500';
    const res = await createPublicLead(leadRequest('10.0.0.26'));
    const body = (await res.json()) as { id?: string };
    await AppSettings.updateOne(
      { key: 'default' },
      {
        $set: {
          monitorLastAlertKey: 'ok',
          monitorFingerprint: 'ok',
          monitorAlertFailCount: 0,
          monitorLastAlertAttemptAt: null,
        },
      },
    );

    telegramMode = 'ok';
    telegramCalls = [];
    await evaluateMonitorAndNotify();
    const firstAlerts = telegramCalls.filter((c) =>
      c.text.includes('збій сповіщень'),
    ).length;
    assert(firstAlerts === 1, `incident A alert delivered, got ${firstAlerts}`);
    const afterAlert = await AppSettings.findOne({ key: 'default' }).lean();
    const incidentKey = afterAlert?.monitorLastAlertKey;
    assert(incidentKey && incidentKey !== 'ok', 'incident A stored as delivered');

    await Lead.updateOne(
      { _id: body.id },
      {
        $set: {
          'notify.lead.status': 'sent',
          'notify.agent.status': 'sent',
        },
      },
    );
    telegramMode = '500';
    telegramCalls = [];
    await evaluateMonitorAndNotify();
    const failedRecoveries = telegramCalls.filter((c) =>
      c.text.includes('знову працюють'),
    ).length;
    assert(failedRecoveries >= 1, `recovery attempted, got ${failedRecoveries}`);
    const afterRecoveryFail = await AppSettings.findOne({ key: 'default' }).lean();
    assert(
      afterRecoveryFail?.monitorLastAlertKey === incidentKey,
      'failed recovery not stored as delivered',
    );
    assert(afterRecoveryFail?.monitorFingerprint === 'ok', 'health fingerprint recovered');

    await Lead.updateOne(
      { _id: body.id },
      {
        $set: {
          'notify.lead.status': 'failed',
          'notify.lead.retryable': true,
          'notify.agent.status': 'sent',
        },
      },
    );
    telegramMode = 'ok';
    telegramCalls = [];
    await sleep(50);
    await evaluateMonitorAndNotify();
    const secondAlerts = telegramCalls.filter((c) =>
      c.text.includes('збій сповіщень'),
    ).length;
    assert(
      secondAlerts === 1,
      `same incident after recovery must alert again, got ${secondAlerts}`,
    );
  });

  await run('failed retry of returned incident waits for cooldown', async () => {
    telegramMode = '500';
    const res = await createPublicLead(leadRequest('10.0.0.27'));
    const body = (await res.json()) as { id?: string };
    await AppSettings.updateOne(
      { key: 'default' },
      {
        $set: {
          monitorLastAlertKey: 'ok',
          monitorFingerprint: 'ok',
          monitorAlertFailCount: 0,
          monitorLastAlertAttemptAt: null,
        },
      },
    );

    telegramMode = 'ok';
    await evaluateMonitorAndNotify();
    const afterAlert = await AppSettings.findOne({ key: 'default' }).lean();
    const incidentKey = afterAlert?.monitorLastAlertKey;
    assert(incidentKey && incidentKey !== 'ok', 'incident A stored as delivered');

    await Lead.updateOne(
      { _id: body.id },
      {
        $set: {
          'notify.lead.status': 'sent',
          'notify.agent.status': 'sent',
        },
      },
    );
    telegramMode = '500';
    await evaluateMonitorAndNotify();
    const afterRecoveryFail = await AppSettings.findOne({ key: 'default' }).lean();
    assert(
      afterRecoveryFail?.monitorLastAlertKey === incidentKey,
      'failed recovery not stored as delivered',
    );

    await Lead.updateOne(
      { _id: body.id },
      {
        $set: {
          'notify.lead.status': 'failed',
          'notify.lead.retryable': true,
          'notify.agent.status': 'sent',
        },
      },
    );
    telegramMode = '401';
    telegramCalls = [];
    await AppSettings.updateOne(
      { key: 'default' },
      { $set: { monitorLastAlertAttemptAt: new Date(Date.now() - 1_000) } },
    );
    await evaluateMonitorAndNotify();
    const failedRetry = telegramCalls.filter((c) =>
      c.text.includes('збій сповіщень'),
    ).length;
    assert(failedRetry === 1, `returned incident alert attempted, got ${failedRetry}`);
    const afterFailedRetry = await AppSettings.findOne({ key: 'default' }).lean();
    assert(
      afterFailedRetry?.monitorLastAlertKey === incidentKey,
      'failed retry not stored as delivered',
    );
    assert(
      (afterFailedRetry?.monitorAlertFailCount || 0) > 0,
      'failed retry incremented fail count',
    );

    telegramMode = 'ok';
    telegramCalls = [];
    await AppSettings.updateOne(
      { key: 'default' },
      { $set: { monitorLastAlertAttemptAt: new Date(Date.now() + 60_000) } },
    );
    await evaluateMonitorAndNotify();
    const beforeCooldown = telegramCalls.filter((c) =>
      c.text.includes('збій сповіщень'),
    ).length;
    assert(beforeCooldown === 0, `no retry before cooldown, got ${beforeCooldown}`);

    telegramCalls = [];
    await AppSettings.updateOne(
      { key: 'default' },
      { $set: { monitorLastAlertAttemptAt: new Date(Date.now() - 1_000) } },
    );
    await evaluateMonitorAndNotify();
    const afterCooldown = telegramCalls.filter((c) =>
      c.text.includes('збій сповіщень'),
    ).length;
    assert(
      afterCooldown === 1,
      `one successful retry after cooldown, got ${afterCooldown}`,
    );

    telegramCalls = [];
    await evaluateMonitorAndNotify();
    const duplicate = telegramCalls.filter((c) =>
      c.text.includes('збій сповіщень'),
    ).length;
    assert(duplicate === 0, `no duplicate after successful retry, got ${duplicate}`);

    await AppSettings.updateOne(
      { key: 'default' },
      {
        $set: {
          monitorLastAlertKey: 'ok',
          monitorFingerprint: 'ok',
          monitorAlertFailCount: 0,
          monitorLastAlertAttemptAt: null,
        },
      },
    );
    telegramMode = '500';
    for (let i = 0; i < ALERT_MAX_FAILS; i++) {
      await evaluateMonitorAndNotify();
      await sleep(50);
    }
    telegramCalls = [];
    await sleep(50);
    const blocked = await evaluateMonitorAndNotify();
    const afterLimit = telegramCalls.filter((c) =>
      c.text.includes('збій сповіщень'),
    ).length;
    assert(afterLimit === 0, `five-error limit preserved, got ${afterLimit}`);
    assert(blocked.skipped === 'max_fails', 'max fails skip preserved');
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
