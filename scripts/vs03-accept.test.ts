/**
 * Isolated VS-03.1 regression: MongoMemoryReplSet with real transactions.
 * Does not use production Mongo, Atlas, Vercel, or real Telegram.
 */
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function installFetchMock() {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('api.telegram.org')) {
      return jsonResponse(200, { ok: true, result: { message_id: 1 } });
    }
    if (url.includes('hc-ping.test')) {
      return jsonResponse(200, { ok: true });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;
}

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

function acceptRequest(id: string, date: string, time: string) {
  return new Request('http://localhost/api/admin/leads/accept', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, date, time }),
  });
}

async function main() {
  const replset = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  process.env.MONGODB_URI = replset.getUri();
  process.env.TELEGRAM_BOT_TOKEN = 'test-token';
  process.env.TELEGRAM_CHAT_ID = '1000';
  process.env.GROQ_API_KEY = 'test-dummy-key';
  process.env.MONITOR_ALERT_COOLDOWN_MS = '40';
  installFetchMock();

  const { POST: acceptPOST } = await import(
    '../src/app/api/admin/leads/accept/route'
  );
  const { PATCH: patchLead, DELETE: deleteLead } = await import(
    '../src/app/api/admin/leads/route'
  );
  const { POST: postClient, PATCH: patchClient } = await import(
    '../src/app/api/admin/clients/route'
  );
  const { acceptLeadTestHooks } = await import('../src/lib/accept-lead');
  const { emptyNotifyPart, retryPendingLeadNotifications } = await import(
    '../src/lib/lead-notify'
  );
  const { getHealthSnapshot } = await import('../src/lib/monitor');
  const { loadReminders, formatMasterDigestHtml } = await import(
    '../src/lib/reminders'
  );
  const {
    isValidDateStr,
    isValidTimeStr,
    localTodayStr,
    addDaysToDateStr,
  } = await import('../src/lib/appointments');
  const Lead = (await import('../src/models/Lead')).default;
  const Client = (await import('../src/models/Client')).default;
  const ClientPhoneLock = (await import('../src/models/ClientPhoneLock'))
    .default;
  const AppSettings = (await import('../src/models/AppSettings')).default;
  const connectToDatabase = (await import('../src/lib/mongodb')).default;
  await connectToDatabase();
  await ClientPhoneLock.syncIndexes();

  const results: { name: string; ok: boolean; detail?: string }[] = [];
  const today = localTodayStr();
  const future = addDaysToDateStr(today, 10);
  const later = addDaysToDateStr(today, 20);

  async function run(name: string, fn: () => Promise<void>) {
    acceptLeadTestHooks.afterClientWrite = undefined;
    acceptLeadTestHooks.beforeLeadConvert = undefined;
    await Lead.deleteMany({});
    await Client.deleteMany({});
    await ClientPhoneLock.deleteMany({});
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

  async function createOpenLead(overrides: Record<string, unknown> = {}) {
    return Lead.create({
      name: 'Олена Тест',
      contact: '+380501112233',
      selections: ['Ноги'],
      type: 'Запис з кнопки',
      status: 'Новий',
      notifyLeadText: 'НОВА ЗАЯВКА test',
      notifyAgentText: 'Асистент CRM test',
      notify: {
        lead: { ...emptyNotifyPart(), status: 'failed', lastKind: 'server' },
        agent: { ...emptyNotifyPart(), status: 'sent', sentAt: new Date() },
      },
      ...overrides,
    });
  }

  await run('new client accept is atomic', async () => {
    const lead = await createOpenLead();
    const res = await acceptPOST(acceptRequest(String(lead._id), future, '11:30'));
    const body = (await res.json()) as {
      ok?: boolean;
      client?: { _id?: string; visits?: unknown[]; nextAppointment?: string };
    };
    assert(res.status === 200 && body.ok, 'accept succeeded');
    const storedLead = await Lead.findById(lead._id).lean();
    const clients = await Client.find({ phone: '+380501112233' });
    assert(storedLead?.status === 'Конвертовано', 'lead converted');
    assert(String(storedLead?.convertedClientId) === String(clients[0]._id), 'lead linked');
    assert(clients.length === 1, 'one client created');
    assert(clients[0].nextAppointment === future, 'calendar date saved');
    assert(clients[0].nextAppointmentTime === '11:30', 'calendar time saved');
    assert(clients[0].visits.length === 1, 'history written once');
    assert(
      /^\d{1,2}\.\d{1,2}\.\d{4}$/.test(String(clients[0].visits[0].date)),
      'visit history keeps uk-UA date format',
    );
    assert(storedLead?.notify?.lead?.status === 'failed', 'factual lead notify kept');
    assert(storedLead?.notify?.agent?.status === 'sent', 'factual agent notify kept');
    assert(storedLead?.notifyResolvedAt, 'VS-02 incident closed');
  });

  await run('existing client without future slot is updated once', async () => {
    await Client.create({
      name: 'Олена Тест',
      phone: '+380501112233',
      visits: [{ date: '01.01.2026', zones: ['Руки'], notes: 'old', price: 100 }],
      nextAppointment: '',
      nextAppointmentTime: '',
    });
    const lead = await createOpenLead();
    const res = await acceptPOST(acceptRequest(String(lead._id), future, '12:00'));
    assert(res.status === 200, 'accept existing');
    const client = await Client.findOne({ phone: '+380501112233' });
    assert(client?.visits.length === 2, 'history appended once');
    assert(client?.nextAppointment === future, 'appointment set');
    assert((await Client.countDocuments({ phone: '+380501112233' })) === 1, 'no second client');
  });

  await run('rollback after client write', async () => {
    const lead = await createOpenLead();
    acceptLeadTestHooks.afterClientWrite = async () => {
      throw new Error('forced_after_client');
    };
    const res = await acceptPOST(acceptRequest(String(lead._id), future, '10:00'));
    assert(res.status >= 400, 'accept failed');
    const storedLead = await Lead.findById(lead._id).lean();
    assert(storedLead?.status === 'Новий', 'lead stayed open');
    assert(!storedLead?.convertedClientId, 'no client link');
    assert((await Client.countDocuments({})) === 0, 'client write rolled back');
  });

  await run('rollback before lead status change', async () => {
    const lead = await createOpenLead();
    acceptLeadTestHooks.beforeLeadConvert = async () => {
      throw new Error('forced_before_convert');
    };
    const res = await acceptPOST(acceptRequest(String(lead._id), future, '10:00'));
    assert(res.status >= 400, 'accept failed');
    const storedLead = await Lead.findById(lead._id).lean();
    assert(storedLead?.status === 'Новий', 'status not converted');
    assert((await Client.countDocuments({})) === 0, 'client rolled back before convert');
  });

  await run('double accept is idempotent', async () => {
    const lead = await createOpenLead();
    const first = await acceptPOST(acceptRequest(String(lead._id), future, '10:00'));
    const second = await acceptPOST(acceptRequest(String(lead._id), later, '15:00'));
    assert(first.status === 200 && second.status === 200, 'both succeed');
    const secondBody = (await second.json()) as { alreadyAccepted?: boolean };
    assert(secondBody.alreadyAccepted === true, 'second marked already accepted');
    const client = await Client.findOne({ phone: '+380501112233' });
    assert((await Client.countDocuments({})) === 1, 'one client');
    assert(client?.visits.length === 1, 'history not duplicated');
    assert(client?.nextAppointment === future, 'first appointment kept');
  });

  await run('parallel accept of the same lead', async () => {
    const lead = await createOpenLead();
    const [a, b] = await Promise.all([
      acceptPOST(acceptRequest(String(lead._id), future, '10:00')),
      acceptPOST(acceptRequest(String(lead._id), future, '10:00')),
    ]);
    assert(a.status === 200 && b.status === 200, 'both parallel calls succeed');
    assert((await Client.countDocuments({})) === 1, 'one client after parallel');
    const client = await Client.findOne({});
    assert(client?.visits.length === 1, 'one history row after parallel');
    const storedLead = await Lead.findById(lead._id).lean();
    assert(storedLead?.status === 'Конвертовано', 'lead converted once');
  });

  await run('retry after lost HTTP response', async () => {
    const lead = await createOpenLead();
    const first = await acceptPOST(acceptRequest(String(lead._id), future, '13:00'));
    assert(first.status === 200, 'first commit ok');
    const retry = await acceptPOST(acceptRequest(String(lead._id), future, '13:00'));
    const body = (await retry.json()) as { alreadyAccepted?: boolean };
    assert(retry.status === 200 && body.alreadyAccepted, 'retry after lost response');
    const client = await Client.findOne({});
    assert(client?.visits.length === 1, 'no extra history');
    assert((await Client.countDocuments({})) === 1, 'no extra client');
  });

  await run('retry after later reschedule does not overwrite calendar', async () => {
    const lead = await createOpenLead();
    await acceptPOST(acceptRequest(String(lead._id), future, '10:00'));
    const client = await Client.findOne({});
    const patch = await patchClient(
      new Request('http://localhost/api/admin/clients', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: String(client!._id),
          nextAppointment: later,
          nextAppointmentTime: '16:00',
        }),
      }),
    );
    assert(patch.status === 200, 'manual reschedule saved');
    const retry = await acceptPOST(acceptRequest(String(lead._id), future, '10:00'));
    assert(retry.status === 200, 'retry after reschedule');
    const fresh = await Client.findById(client!._id);
    assert(fresh?.nextAppointment === later, 'rescheduled date kept');
    assert(fresh?.nextAppointmentTime === '16:00', 'rescheduled time kept');
    assert(fresh?.visits.length === 1, 'history unchanged on retry');
  });

  await run('two leads of the same client in parallel', async () => {
    const leadA = await createOpenLead({ name: 'Олена A' });
    const leadB = await createOpenLead({ name: 'Олена B' });
    const [a, b] = await Promise.all([
      acceptPOST(acceptRequest(String(leadA._id), future, '10:00')),
      acceptPOST(acceptRequest(String(leadB._id), later, '12:00')),
    ]);
    const statuses = [a.status, b.status].sort();
    assert(statuses[0] === 200 && statuses[1] === 409, `one success one conflict, got ${statuses}`);
    assert((await Client.countDocuments({ phone: '+380501112233' })) === 1, 'one client');
    const client = await Client.findOne({ phone: '+380501112233' });
    assert(client?.visits.length === 1, 'history once');
    const open = await Lead.countDocuments({ status: 'Новий' });
    const converted = await Lead.countDocuments({ status: 'Конвертовано' });
    assert(open === 1 && converted === 1, 'losing lead stays open');
  });

  await run('existing future appointment is protected', async () => {
    await Client.create({
      name: 'Олена Тест',
      phone: '+380501112233',
      visits: [],
      nextAppointment: future,
      nextAppointmentTime: '09:00',
      nextAppointmentService: 'Старий запис',
    });
    const lead = await createOpenLead();
    const res = await acceptPOST(acceptRequest(String(lead._id), later, '18:00'));
    const body = (await res.json()) as { error?: string; code?: string };
    assert(res.status === 409, 'conflict status');
    assert(body.code === 'APPOINTMENT_CONFLICT', 'conflict code');
    assert(String(body.error || '').includes('майбутній запис'), 'ukrainian conflict');
    const client = await Client.findOne({ phone: '+380501112233' });
    assert(client?.nextAppointment === future, 'original date kept');
    assert(client?.nextAppointmentTime === '09:00', 'original time kept');
    assert(client?.visits.length === 0, 'history not changed');
    const storedLead = await Lead.findById(lead._id).lean();
    assert(storedLead?.status === 'Новий', 'lead remains available');
  });

  await run('missing and rejected leads', async () => {
    const missing = await acceptPOST(
      acceptRequest('64b64b64b64b64b64b64b64b', future, '10:00'),
    );
    assert(missing.status === 404, 'missing lead 404');
    const rejected = await createOpenLead({ status: 'Відмова' });
    const res = await acceptPOST(acceptRequest(String(rejected._id), future, '10:00'));
    assert(res.status === 409, 'rejected lead blocked');
    assert((await Client.countDocuments({})) === 0, 'no client for rejected');
  });

  await run('invalid dates and times are rejected', async () => {
    assert(!isValidDateStr('2026-02-31'), '31 Feb invalid');
    assert(isValidDateStr('2024-02-29'), 'leap 29 Feb valid');
    assert(!isValidDateStr('2025-02-29'), 'non-leap 29 Feb invalid');
    assert(!isValidDateStr('31-02-2026'), 'wrong date format');
    assert(!isValidTimeStr('25:60'), '25:60 invalid');

    const lead = await createOpenLead();
    const feb31 = await acceptPOST(acceptRequest(String(lead._id), '2026-02-31', '10:00'));
    const leapBad = await acceptPOST(acceptRequest(String(lead._id), '2025-02-29', '10:00'));
    const badFormat = await acceptPOST(acceptRequest(String(lead._id), '31.02.2026', '10:00'));
    const badTime = await acceptPOST(acceptRequest(String(lead._id), future, '25:60'));
    assert(feb31.status === 400, '31 Feb rejected');
    assert(leapBad.status === 400, 'invalid leap day rejected');
    assert(badFormat.status === 400, 'bad format rejected');
    assert(badTime.status === 400, '25:60 rejected');
    const leapOkLead = await createOpenLead({ contact: '+380509998877' });
    const leapOk = await acceptPOST(
      acceptRequest(String(leapOkLead._id), '2024-02-29', '10:00'),
    );
    assert(leapOk.status === 200, '2024-02-29 accepted');
    const stored = await Lead.findById(lead._id).lean();
    assert(stored?.status === 'Новий', 'invalid input did not convert');
  });

  await run('create edit and clear appointment validation', async () => {
    const created = await postClient(
      new Request('http://localhost/api/admin/clients', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Календар',
          phone: '+380501110000',
          nextAppointment: '2026-02-31',
          nextAppointmentTime: '10:00',
        }),
      }),
    );
    assert(created.status === 400, 'create rejects 31 Feb');

    const ok = await postClient(
      new Request('http://localhost/api/admin/clients', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Календар',
          phone: '+380501110000',
          nextAppointment: future,
          nextAppointmentTime: '10:00',
        }),
      }),
    );
    assert(ok.status === 201, 'valid create');
    const client = await Client.findOne({ phone: '+380501110000' });

    const badPatch = await patchClient(
      new Request('http://localhost/api/admin/clients', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: String(client!._id),
          nextAppointment: future,
          nextAppointmentTime: '25:60',
        }),
      }),
    );
    assert(badPatch.status === 400, 'patch rejects 25:60');

    const clear = await patchClient(
      new Request('http://localhost/api/admin/clients', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: String(client!._id),
          nextAppointment: '',
          nextAppointmentTime: '',
        }),
      }),
    );
    assert(clear.status === 200, 'clear appointment allowed');
    const cleared = await Client.findById(client!._id);
    assert(cleared?.nextAppointment === '', 'date cleared');
    assert(cleared?.nextAppointmentTime === '', 'time cleared');
  });

  await run('legacy convert route cannot bypass accept', async () => {
    const lead = await createOpenLead();
    const patch = await patchLead(
      new Request('http://localhost/api/admin/leads', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: String(lead._id), status: 'Конвертовано' }),
      }),
    );
    assert(patch.status === 409, 'direct convert blocked');
    const stored = await Lead.findById(lead._id).lean();
    assert(stored?.status === 'Новий', 'lead still open');
    const del = await deleteLead(
      new Request(`http://localhost/api/admin/leads?id=${lead._id}`, {
        method: 'DELETE',
      }),
    );
    assert(del.status === 200, 'reject via delete still works');
  });

  await run('calendar and digest show accepted slot', async () => {
    const lead = await createOpenLead();
    const res = await acceptPOST(acceptRequest(String(lead._id), today, '14:00'));
    assert(res.status === 200, 'accepted for today');
    const reminders = await loadReminders();
    const digest = formatMasterDigestHtml(reminders);
    assert(
      reminders.today.some((item) => item.time === '14:00' && item.name === 'Олена Тест'),
      'digest today contains slot',
    );
    assert(digest.includes('Олена Тест'), 'digest html contains name');
    assert(digest.includes('14:00'), 'digest html contains time');
    const calendarClients = await Client.find({
      nextAppointment: { $exists: true, $nin: [null, ''] },
    }).lean();
    assert(
      calendarClients.some(
        (c) => c.nextAppointment === today && c.nextAppointmentTime === '14:00',
      ),
      'calendar source has accepted slot',
    );
  });

  await run('VS-02 guarantees after accept', async () => {
    const lead = await createOpenLead();
    await acceptPOST(acceptRequest(String(lead._id), future, '10:00'));
    const stored = await Lead.findById(lead._id).lean();
    assert(stored?.notify?.lead?.status === 'failed', 'failed status preserved');
    assert(stored?.notifyResolvedAt, 'incident resolved');
    const health = await getHealthSnapshot();
    assert(health.failedCount === 0, 'resolved incident not counted');
    await retryPendingLeadNotifications();
    const afterRetry = await Lead.findById(lead._id).lean();
    assert(afterRetry?.notify?.lead?.status === 'failed', 'closed lead not auto-resent');
  });

  const failed = results.filter((item) => !item.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  await mongoose.disconnect();
  await replset.stop();
  if (failed.length) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
