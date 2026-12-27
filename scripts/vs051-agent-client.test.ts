/**
 * Isolated VS-05.1 regression: CRM assistant client resolution.
 * MongoMemoryReplSet + mock Groq and Telegram.
 * Does not use production Mongo, Atlas, Vercel, or real notifications.
 */
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { performance } from 'node:perf_hooks';

type GroqToolCall = {
  name: 'propose_set_appointment' | 'propose_clear_appointment';
  args: Record<string, string>;
};

let groqTool: GroqToolCall | null = null;
let telegramCalls = 0;

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function installFetchMock() {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);

    if (url.includes('api.groq.com')) {
      if (!groqTool) {
        return jsonResponse(200, {
          choices: [{ message: { content: 'mock-agent-reply' } }],
        });
      }
      return jsonResponse(200, {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: 'call_vs051',
                  type: 'function',
                  function: {
                    name: groqTool.name,
                    arguments: JSON.stringify(groqTool.args),
                  },
                },
              ],
            },
          },
        ],
      });
    }

    if (url.includes('api.telegram.org')) {
      telegramCalls += 1;
      return jsonResponse(200, {
        ok: true,
        result: { message_id: telegramCalls },
      });
    }

    throw new Error(`Unexpected fetch: ${url} ${String(init?.body || '')}`);
  }) as typeof fetch;
}

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

function percentile(values: number[], p: number) {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.ceil((p / 100) * sorted.length) - 1,
  );
  return Math.round(sorted[idx] * 100) / 100;
}

function agentRequest(body: Record<string, unknown>) {
  return new Request('http://localhost/api/admin/agent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function readJson(res: Response) {
  return (await res.json()) as {
    reply?: string;
    proposal?: {
      type: string;
      clientId: string;
      clientName: string;
      date?: string;
      time?: string;
    };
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
  process.env.GROQ_API_KEY = 'test-dummy-key';

  installFetchMock();

  const { POST } = await import('../src/app/api/admin/agent/route');
  const { resolveCrmClient, confirmAgentAction } = await import(
    '../src/lib/admin-agent'
  );
  const { default: Client } = await import('../src/models/Client');
  const { default: connectToDatabase } = await import('../src/lib/mongodb');
  const { MONGO_UNAVAILABLE_MESSAGE } = await import(
    '../src/lib/mongo-unavailable'
  );
  await connectToDatabase();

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

  async function askSet(query: string, date = '2027-03-10', time = '11:00') {
    groqTool = {
      name: 'propose_set_appointment',
      args: { client_query: query, date, time, service: 'ноги' },
    };
    return readJson(
      await POST(
        agentRequest({
          message: `запиши ${query}`,
        }),
      ),
    );
  }

  async function askClear(query: string) {
    groqTool = {
      name: 'propose_clear_appointment',
      args: { client_query: query },
    };
    return readJson(
      await POST(
        agentRequest({
          message: `скасуй запис ${query}`,
        }),
      ),
    );
  }

  const filler = Array.from({ length: 80 }, (_, i) => ({
    name: `Filler ${i + 1}`,
    phone: `38050100${String(1000 + i).slice(-4)}`,
  }));
  await Client.insertMany(filler);

  const client81 = await Client.create({
    name: 'Client Eighty One',
    phone: '+380 67 111 22 81',
  });
  const client1000 = await Client.create({
    name: 'Client One Thousand',
    phone: '380671110000',
  });

  await run('client 81 is resolved beyond the old 80-document window', async () => {
    const body = await askSet('+380 67 111 22 81');
    assert(body.proposal?.clientId === String(client81._id), 'client 81 id');
    assert(body.proposal?.clientName === 'Client Eighty One', 'client 81 name');
  });

  await run('client 1000 is resolved by exact phone', async () => {
    const extra = Array.from({ length: 918 }, (_, i) => ({
      name: `Bulk ${i + 82}`,
      phone: `38050200${String(1000 + i).slice(-4)}`,
    }));
    await Client.insertMany(extra);
    assert((await Client.countDocuments()) >= 1000, 'seeded 1000 clients');
    const body = await askSet('380671110000');
    assert(body.proposal?.clientId === String(client1000._id), 'client 1000 id');
  });

  await run('two identical names are ambiguous and do not propose', async () => {
    await Client.create({ name: 'Olena Twin', phone: '380671111001' });
    await Client.create({ name: 'Olena Twin', phone: '380671111002' });
    const before = await Client.countDocuments({
      nextAppointment: '2027-03-10',
    });
    const body = await askSet('Olena Twin');
    assert(!body.proposal, 'duplicate name created a proposal');
    assert(
      String(body.reply || '').includes('кілька клієнтів'),
      `duplicate name reply ${body.reply}`,
    );
    assert(
      (await Client.countDocuments({ nextAppointment: '2027-03-10' })) === before,
      'duplicate name changed calendar',
    );
  });

  await run('two identical full phones are ambiguous', async () => {
    await Client.create({ name: 'Phone Twin A', phone: '+380 50 999 88 77' });
    await Client.create({ name: 'Phone Twin B', phone: '380509998877' });
    const body = await askSet('+380 50 999 88 77');
    assert(!body.proposal, 'duplicate phone created a proposal');
    assert(
      String(body.reply || '').includes('повний номер телефону'),
      `duplicate phone reply ${body.reply}`,
    );
  });

  await run('two phones with the same last 6 digits are ambiguous', async () => {
    await Client.create({ name: 'Frag A', phone: '380501234567' });
    await Client.create({ name: 'Frag B', phone: '380671234567' });
    const setBody = await askSet('1234567');
    assert(!setBody.proposal, 'fragment set created a proposal');
    const clearBody = await askClear('1234567');
    assert(!clearBody.proposal, 'fragment clear created a proposal');
    assert(
      String(setBody.reply || '').includes('кілька клієнтів'),
      `fragment reply ${setBody.reply}`,
    );
  });

  await run('unique partial name resolves one client', async () => {
    const unique = await Client.create({
      name: 'Zlata UniquePartial',
      phone: '380671119999',
    });
    const body = await askSet('UniquePartial');
    assert(body.proposal?.clientId === String(unique._id), 'partial unique id');
  });

  await run('exact phone wins over another client fragment', async () => {
    const exact = await Client.create({
      name: 'Exact Phone',
      phone: '380931112233',
    });
    await Client.create({
      name: 'Fragment Holder',
      phone: '380931112233999',
    });
    const body = await askSet('380931112233');
    assert(body.proposal?.clientId === String(exact._id), 'exact phone priority');
  });

  await run('document order does not choose the client', async () => {
    const first = await Client.create({
      name: 'Order Twin',
      phone: '380671110011',
    });
    const second = await Client.create({
      name: 'Order Twin',
      phone: '380671110012',
    });
    const ambiguous = await askSet('Order Twin');
    assert(!ambiguous.proposal, 'order twins proposed a client');

    await Client.deleteOne({ _id: first._id });
    const afterDelete = await askSet('Order Twin');
    assert(
      afterDelete.proposal?.clientId === String(second._id),
      'remaining unique twin',
    );

    await Client.create({ name: 'Order Twin', phone: '380671110013' });
    const again = await askClear('Order Twin');
    assert(!again.proposal, 'reinserted twin proposed a client');
  });

  await run('missing client is reported as not found', async () => {
    const body = await askSet('Nobody In CRM 000');
    assert(!body.proposal, 'missing client proposed');
    assert(
      String(body.reply || '').includes('не знайдено'),
      `missing reply ${body.reply}`,
    );
  });

  await run('special characters in a name are matched literally', async () => {
    const special = await Client.create({
      name: 'Olena (VIP)* [test]',
      phone: '380671118888',
    });
    const body = await askSet('Olena (VIP)* [test]');
    assert(body.proposal?.clientId === String(special._id), 'special name id');

    const regexProbe = await askSet('Olena (VIP).*');
    assert(!regexProbe.proposal, 'regex probe matched a client');
  });

  await run('successful confirm updates only the chosen client', async () => {
    const chosen = await Client.create({
      name: 'Chosen Action',
      phone: '380671117777',
      nextAppointment: '',
    });
    const other = await Client.create({
      name: 'Chosen Action Other',
      phone: '380671117778',
    });
    const body = await askSet('380671117777', '2027-04-12', '15:30');
    assert(body.proposal?.clientId === String(chosen._id), 'chosen proposal');
    groqTool = null;
    const confirmed = await readJson(
      await POST(agentRequest({ confirm: body.proposal })),
    );
    assert(
      String(confirmed.reply || '').includes('Збережено'),
      `confirm reply ${confirmed.reply}`,
    );
    const fresh = await Client.findById(chosen._id).lean();
    const untouched = await Client.findById(other._id).lean();
    assert(fresh?.nextAppointment === '2027-04-12', 'chosen date saved');
    assert(fresh?.nextAppointmentTime === '15:30', 'chosen time saved');
    assert(!untouched?.nextAppointment, 'other client calendar changed');
  });

  await run('deleted client before confirm does not switch to a namesake', async () => {
    const target = await Client.create({
      name: 'Delete Before Confirm',
      phone: '380671116666',
    });
    const namesake = await Client.create({
      name: 'Delete Before Confirm',
      phone: '380671116667',
      nextAppointment: '2027-05-01',
      nextAppointmentTime: '10:00',
    });
    const body = await askClear('380671116666');
    assert(body.proposal?.clientId === String(target._id), 'clear proposal id');
    await Client.deleteOne({ _id: target._id });
    const confirmed = await confirmAgentAction({
      type: 'clear_appointment',
      clientId: String(target._id),
      clientName: 'Delete Before Confirm',
    });
    assert(
      confirmed.reply.includes('нічого не змінено'),
      `deleted confirm ${confirmed.reply}`,
    );
    const still = await Client.findById(namesake._id).lean();
    assert(still?.nextAppointment === '2027-05-01', 'namesake calendar changed');
  });

  await run('ambiguous set and clear leave the calendar unchanged', async () => {
    const a = await Client.create({
      name: 'Ambiguous Pair',
      phone: '380671115551',
      nextAppointment: '2027-06-01',
      nextAppointmentTime: '12:00',
    });
    const b = await Client.create({
      name: 'Ambiguous Pair',
      phone: '380671115552',
      nextAppointment: '2027-06-02',
      nextAppointmentTime: '13:00',
    });
    const setBody = await askSet('Ambiguous Pair', '2027-06-10', '16:00');
    const clearBody = await askClear('Ambiguous Pair');
    assert(!setBody.proposal && !clearBody.proposal, 'ambiguous proposal leaked');
    const freshA = await Client.findById(a._id).lean();
    const freshB = await Client.findById(b._id).lean();
    assert(freshA?.nextAppointment === '2027-06-01', 'client A changed');
    assert(freshB?.nextAppointment === '2027-06-02', 'client B changed');
  });

  await run('F1 telegram username is not treated as a phone fragment', async () => {
    const anna = await Client.create({
      name: 'Anna Telegram',
      phone: '@anna741852',
      nextAppointment: '2027-08-01',
      nextAppointmentTime: '11:00',
    });
    const ira = await Client.create({
      name: 'Ira Phone',
      phone: '+380 67 333 22 11',
      nextAppointment: '2027-08-02',
      nextAppointmentTime: '12:00',
    });

    const fragment = await askSet('741852');
    assert(
      fragment.proposal?.clientId !== String(anna._id),
      'digit fragment matched telegram username',
    );
    const other = await askSet('@other741852');
    assert(!other.proposal, 'missing username fell back to another client');
    assert(
      String(other.reply || '').includes('не знайдено'),
      `missing username reply ${other.reply}`,
    );

    const exact = await askSet('@anna741852');
    assert(exact.proposal?.clientId === String(anna._id), 'exact username');
    const cased = await askClear('@Anna741852');
    assert(cased.proposal?.clientId === String(anna._id), 'username case');
    const phone = await askSet('+380 67 333 22 11');
    assert(phone.proposal?.clientId === String(ira._id), 'ira exact phone');

    await Client.deleteOne({ _id: anna._id });
    const afterDelete = await askClear('@anna741852');
    assert(!afterDelete.proposal, 'deleted username proposed Ira');
    const iraFresh = await Client.findById(ira._id).lean();
    assert(iraFresh?.nextAppointment === '2027-08-02', 'Ira calendar changed');
  });

  await run('F1 telegram username without digits and duplicate usernames', async () => {
    const plain = await Client.create({
      name: 'Plain Telegram',
      phone: '@velvetmaster',
    });
    const named = await Client.create({
      name: 'Olena 123456',
      phone: '380671110099',
    });
    const byUsername = await askSet('@velvetmaster');
    assert(byUsername.proposal?.clientId === String(plain._id), 'username without digits');
    const byName = await askSet('Olena 123456');
    assert(byName.proposal?.clientId === String(named._id), 'name with digits');

    const twinA = await Client.create({
      name: 'Twin A',
      phone: '@sameuser',
      nextAppointment: '2027-08-03',
      nextAppointmentTime: '10:00',
    });
    const twinB = await Client.create({
      name: 'Twin B',
      phone: '@SameUser',
      nextAppointment: '2027-08-04',
      nextAppointmentTime: '10:30',
    });
    const setTwin = await askSet('@sameuser');
    const clearTwin = await askClear('@sameuser');
    assert(!setTwin.proposal && !clearTwin.proposal, 'duplicate username proposed');
    assert(
      String(setTwin.reply || '').includes('кілька клієнтів'),
      `duplicate username reply ${setTwin.reply}`,
    );
    const freshA = await Client.findById(twinA._id).lean();
    const freshB = await Client.findById(twinB._id).lean();
    assert(freshA?.nextAppointment === '2027-08-03', 'twin A calendar changed');
    assert(freshB?.nextAppointment === '2027-08-04', 'twin B calendar changed');
  });

  await run('client 50000 is resolved and lookup stays bounded', async () => {
    const docs = Array.from({ length: 50000 }, (_, i) => ({
      name: `Perf Client ${i + 1}`,
      phone: `38063${String(1000000 + i).slice(-7)}`,
      nextAppointment: '',
      nextAppointmentTime: '',
      nextAppointmentService: '',
    }));
    for (let i = 0; i < docs.length; i += 2000) {
      await Client.insertMany(docs.slice(i, i + 2000), { ordered: false });
    }
    const last = await Client.findOne({ name: 'Perf Client 50000' }).lean();
    assert(last, 'client 50000 missing');

    const explainFind = await Client.collection
      .find({}, { projection: { name: 1, phone: 1 } })
      .explain('executionStats');
    const explainName = await Client.collection
      .find(
        { name: 'Perf Client 50000' },
        {
          projection: { name: 1, phone: 1 },
          collation: { locale: 'uk', strength: 2 },
        },
      )
      .limit(2)
      .explain('executionStats');

    const samples: number[] = [];
    for (let i = 0; i < 11; i += 1) {
      const t0 = performance.now();
      const resolved = await resolveCrmClient(String(last?.phone || ''));
      samples.push(performance.now() - t0);
      assert(resolved.status === 'found', 'perf phone resolve');
      if (resolved.status === 'found') {
        assert(
          String(resolved.client._id) === String(last?._id),
          'perf client 50000',
        );
      }
    }

    const nameSamples: number[] = [];
    for (let i = 0; i < 11; i += 1) {
      const t0 = performance.now();
      const resolved = await resolveCrmClient('Perf Client 50000');
      nameSamples.push(performance.now() - t0);
      assert(resolved.status === 'found', 'perf name resolve');
    }

    const fragmentSamples: number[] = [];
    const fragment = String(last?.phone || '').slice(-6);
    for (let i = 0; i < 11; i += 1) {
      const t0 = performance.now();
      await resolveCrmClient(fragment);
      fragmentSamples.push(performance.now() - t0);
    }

    console.log(
      JSON.stringify(
        {
          volume: await Client.countDocuments(),
          engine: 'MongoMemoryReplSet local, not Atlas',
          phoneScan: {
            stage: explainFind.queryPlanner?.winningPlan?.stage,
            docs: explainFind.executionStats?.totalDocsExamined,
            keys: explainFind.executionStats?.totalKeysExamined,
            execMs: explainFind.executionStats?.executionTimeMillis,
          },
          exactName: {
            stage: explainName.queryPlanner?.winningPlan?.stage,
            docs: explainName.executionStats?.totalDocsExamined,
            keys: explainName.executionStats?.totalKeysExamined,
            execMs: explainName.executionStats?.executionTimeMillis,
            nReturned: explainName.executionStats?.nReturned,
          },
          p95: {
            exactPhone: percentile(samples, 95),
            exactName: percentile(nameSamples, 95),
            phoneFragment: percentile(fragmentSamples, 95),
          },
          p50: {
            exactPhone: percentile(samples, 50),
            exactName: percentile(nameSamples, 50),
            phoneFragment: percentile(fragmentSamples, 50),
          },
        },
        null,
        2,
      ),
    );

    const body = await askSet(String(last?.phone || ''), '2027-07-01', '10:00');
    assert(
      body.proposal?.clientId === String(last?._id),
      'client 50000 proposal',
    );
  });

  await run('MongoDB unavailable is distinct from not found', async () => {
    groqTool = {
      name: 'propose_set_appointment',
      args: {
        client_query: '380671110000',
        date: '2027-03-10',
        time: '11:00',
      },
    };
    await mongoose.disconnect();
    await replset.stop();
    const body = await readJson(
      await POST(agentRequest({ message: 'запиши 380671110000' })),
    );
    assert(!body.proposal, 'unavailable mongo proposed a client');
    assert(
      body.reply === MONGO_UNAVAILABLE_MESSAGE,
      `unavailable reply ${body.reply}`,
    );
    const resolved = await resolveCrmClient('380671110000');
    assert(resolved.status === 'unavailable', `resolve status ${resolved.status}`);
  });

  const failed = results.filter((item) => !item.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
  await replset.stop().catch(() => undefined);
  if (failed.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
