/**
 * Isolated VS-05.2b R1-R4 regression on real admin route handlers.
 * MongoMemoryReplSet only. Does not use production Mongo, Atlas, Vercel,
 * or real notifications.
 */
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import * as listState from '../src/lib/clients-list-state';
import { addDaysToDateStr, localTodayStr } from '../src/lib/appointments';

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

let passed = 0;
let failed = 0;

async function run(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    failed += 1;
    console.error(
      `FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

type Row = Record<string, unknown> & { _id: string; name: string };

function clientDoc(i: number, extra: Record<string, unknown> = {}) {
  const updatedAt = new Date(Date.UTC(2026, 5, 1, 12, 0, 0) + i * 1000);
  return {
    name: `Клієнт ${i}`,
    phone: `+38050${String(2000000 + i).slice(-7)}`,
    telegram: '',
    source: 'Сайт',
    visits: [{ date: '10.04.2026', zones: ['Пахви'], notes: '', price: 0 }],
    generalNotes: 'old',
    nextAppointment: '2027-01-10',
    nextAppointmentTime: '11:00',
    nextAppointmentService: 'Пахви',
    createdAt: updatedAt,
    updatedAt,
    ...extra,
  };
}

async function main() {
  const replset = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  process.env.MONGODB_URI = replset.getUri();
  process.env.TELEGRAM_BOT_TOKEN = 'test-token';
  process.env.TELEGRAM_CHAT_ID = '1000';
  process.env.GROQ_API_KEY = '';
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('api.telegram.org')) {
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  const { GET, PATCH } = await import('../src/app/api/admin/clients/route');
  const { POST: acceptPOST } = await import(
    '../src/app/api/admin/leads/accept/route'
  );
  const { default: connectToDatabase } = await import('../src/lib/mongodb');
  await connectToDatabase();
  const col = mongoose.connection.collection('clients');

  const search = async (q: string, sort = 'newest') => {
    const res = await GET(
      new Request(
        `http://localhost/api/admin/clients?limit=100&sort=${sort}&q=${encodeURIComponent(q)}`,
      ),
    );
    assert(res.status === 200, `search ${q} status ${res.status}`);
    return ((await res.json()) as { clients: Row[] }).clients.map((c) => c.name);
  };

  const patch = async (id: string, updates: Record<string, unknown>) => {
    const res = await PATCH(
      new Request('http://localhost/api/admin/clients', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, ...updates }),
      }),
    );
    return { status: res.status, body: (await res.json()) as Row };
  };

  const byId = async (id: string) => {
    const res = await GET(
      new Request(`http://localhost/api/admin/clients?id=${id}`),
    );
    return ((await res.json()) as { client: Row }).client;
  };

  const fields = [
    'generalNotes',
    'nextAppointment',
    'nextAppointmentTime',
    'nextAppointmentService',
  ] as const;

  for (const field of fields) {
    await run(`R3 clearing ${field} requires the field in the response`, async () => {
      await col.deleteMany({});
      const { insertedId } = await col.insertOne(clientDoc(1));
      const id = String(insertedId);
      const updates = { [field]: '' };
      for (const body of [
        { _id: id },
        { client: { _id: id } },
        { _id: id, [field]: null },
        { _id: id, [field]: 0 },
        { _id: id, [field]: [] },
      ]) {
        const outcome = listState.interpretPatchResponse({
          status: 200,
          parseError: false,
          body,
          expectedId: id,
          updates,
        });
        assert(outcome === 'unknown', `${JSON.stringify(body)} gave ${outcome}`);
      }
      const before = await byId(id);
      assert(!listState.clientUpdatesPersisted(before, updates), 'old value not confirmed');
      const saved = await patch(id, updates);
      assert(saved.status === 200, `PATCH ${saved.status}`);
      assert(saved.body[field] === '', 'PATCH returns the cleared field');
      assert(
        listState.interpretPatchResponse({
          status: 200,
          parseError: false,
          body: saved.body,
          expectedId: id,
          updates,
        }) === 'saved',
        'real PATCH response confirms the clear',
      );
      assert(listState.clientUpdatesPersisted(await byId(id), updates), 'GET confirms the clear');
      const check = (listState as Record<string, unknown>).checkClientUpdates as
        | ((c: Record<string, unknown>, u: Record<string, unknown>) => string)
        | undefined;
      assert(check, 'checkClientUpdates missing');
      assert(check!({ _id: id }, updates) === 'incomplete', 'incomplete GET stays unknown');
      assert(check!(before, updates) === 'mismatch', 'old value is a mismatch');
    });
  }

  await run('R3 visits confirmation follows the real PATCH and GET contract', async () => {
    await col.deleteMany({});
    const { insertedId } = await col.insertOne(
      clientDoc(2, { visits: [{ date: '01.01.2026' }] }),
    );
    const id = String(insertedId);
    const current = await byId(id);
    const visits = [
      ...(current.visits as unknown[]),
      { date: '02.01.2026', zones: ['Ноги'], notes: '', price: 500 },
    ];
    const saved = await patch(id, { visits });
    assert(saved.status === 200, `PATCH ${saved.status}`);
    assert(listState.clientUpdatesPersisted(saved.body, { visits }), 'PATCH visits confirmed');
    assert(listState.clientUpdatesPersisted(await byId(id), { visits }), 'GET visits confirmed');
    assert(
      !listState.clientUpdatesPersisted(
        { _id: id, visits: [{ date: '02.01.2026' }] },
        { visits: [{ date: '02.01.2026', zones: [], notes: '', price: 0 }] },
      ),
      'incomplete visit is not confirmed',
    );
    const cleared = await patch(id, { visits: [] });
    assert(listState.clientUpdatesPersisted(cleared.body, { visits: [] }), 'empty visits confirmed');
  });

  await run('R4 Telegram in phone and telegram is searchable', async () => {
    await col.deleteMany({});
    await col.insertMany([
      clientDoc(10, { name: 'Anna', phone: '@anna123456', telegram: '' }),
      clientDoc(11, { name: 'Olena', phone: '+380 (67) 765-43-21', telegram: '@Olena24680' }),
      clientDoc(12, { name: 'Bare', phone: 'bareuser777', telegram: '' }),
      clientDoc(13, { name: 'Link', phone: 'https://t.me/linkuser888', telegram: '' }),
      clientDoc(14, { name: 'Plain', phone: '+380931112233', telegram: 'plainuser999', source: 'Instagram' }),
    ]);
    for (const sort of ['newest', 'upcoming']) {
      const expect = async (q: string, names: string[]) => {
        const got = (await search(q, sort)).sort();
        assert(
          got.join(',') === [...names].sort().join(','),
          `${sort} q=${q}: got [${got.join(',')}]`,
        );
      };
      await expect('@anna123456', ['Anna']);
      await expect('@ANNA123456', ['Anna']);
      await expect('anna123', ['Anna']);
      await expect('123456', []);
      await expect('@olena24680', ['Olena']);
      await expect('24680', []);
      await expect('@bareuser777', ['Bare']);
      await expect('777', []);
      await expect('@linkuser888', ['Link']);
      await expect('888', []);
      await expect('@plainuser999', ['Plain']);
      await expect('999', []);
      await expect('@724680', []);
      await expect('0677654321', ['Olena']);
      await expect('+380 (67) 765-43-21', ['Olena']);
      await expect('OLENA', ['Olena']);
      await expect('instagram', ['Plain']);
    }
  });

  await run('R4 accepted lead with Telegram contact is found by handle', async () => {
    await col.deleteMany({});
    const leads = mongoose.connection.collection('leads');
    const { insertedId } = await leads.insertOne({
      name: 'Lead Anna',
      contact: '@leadanna4455',
      selections: ['Ноги'],
      type: 'Квіз',
      status: 'Новий',
      createdAt: new Date(),
    });
    const res = await acceptPOST(
      new Request('http://localhost/api/admin/leads/accept', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: String(insertedId),
          date: addDaysToDateStr(localTodayStr(), 10),
          time: '11:30',
        }),
      }),
    );
    assert(res.status === 200, `accept ${res.status}`);
    const stored = await col.findOne({ name: 'Lead Anna' });
    assert(stored?.phone === '@leadanna4455', 'lead contact stored as before');
    assert((await search('@leadanna4455')).includes('Lead Anna'), 'handle found');
    assert(!(await search('4455')).includes('Lead Anna'), 'digits inside handle ignored');
  });

  console.log(`${passed}/${passed + failed} passed`);
  await mongoose.disconnect();
  await replset.stop();
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
