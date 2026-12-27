/**
 * Isolated VS-05.2a regression: CRM open-leads cursor pagination.
 * MongoMemoryReplSet + real admin leads route handlers.
 * Does not use production Mongo, Atlas, Vercel, or real notifications.
 */
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import {
  decodeLeadsCursor,
  encodeLeadsCursor,
  parseLeadsLimit,
} from '../src/lib/leads-pagination';

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

let passed = 0;

async function run(name: string, fn: () => Promise<void> | void) {
  await fn();
  passed += 1;
  console.log(`PASS ${name}`);
}

type LeadRow = {
  _id: string;
  name: string;
  status?: string;
  createdAt?: string;
  notifyLeadText?: string;
  notifyAgentText?: string;
  idempotencyKey?: string;
};

type Page = {
  leads: LeadRow[];
  nextCursor: string | null;
  hasMore: boolean;
};

function getRequest(query = '') {
  return new Request(`http://localhost/api/admin/leads${query}`);
}

async function readPage(
  GET: (req: Request) => Promise<Response>,
  query = '',
): Promise<{ status: number; body: Page & { error?: string } }> {
  const res = await GET(getRequest(query));
  const body = (await res.json()) as Page & { error?: string };
  return { status: res.status, body };
}

async function collectAll(
  GET: (req: Request) => Promise<Response>,
  limit = 30,
) {
  const ids: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  for (;;) {
    const query = cursor
      ? `?limit=${limit}&cursor=${encodeURIComponent(cursor)}`
      : `?limit=${limit}`;
    const { status, body } = await readPage(GET, query);
    assert(status === 200, `page status ${status}`);
    pages += 1;
    for (const lead of body.leads) ids.push(String(lead._id));
    if (!body.hasMore) {
      assert(body.nextCursor == null, 'last page has no cursor');
      break;
    }
    assert(body.nextCursor, 'hasMore includes cursor');
    cursor = body.nextCursor;
    assert(pages < 10_000, 'pagination did not terminate');
  }
  return { ids, pages };
}

function openLead(i: number, extra: Record<string, unknown> = {}) {
  return {
    name: `Lead ${String(i).padStart(5, '0')}`,
    contact: `38050${String(1000000 + (i % 1000000)).slice(-7)}`,
    experience: 'Не вказано',
    selections: ['Пахви'],
    status: i % 2 === 0 ? 'Новий' : 'В роботі',
    createdAt: new Date(Date.UTC(2026, 5, 1, 12, 0, 0) + i * 1000),
    notifyLeadText: 'secret-lead',
    notifyAgentText: 'secret-agent',
    idempotencyKey: `secret-key-${i}`,
    ...extra,
  };
}

async function insertOpen(
  col: mongoose.mongo.Collection,
  count: number,
  start = 0,
) {
  if (count <= 0) return;
  const batch = 1000;
  for (let offset = 0; offset < count; offset += batch) {
    const docs = [];
    for (let i = offset; i < Math.min(count, offset + batch); i += 1) {
      docs.push(openLead(start + i));
    }
    await col.insertMany(docs, { ordered: false });
  }
}

async function main() {
  const replset = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  process.env.MONGODB_URI = replset.getUri();
  process.env.TELEGRAM_BOT_TOKEN = 'test-token';
  process.env.TELEGRAM_CHAT_ID = '1000';
  process.env.GROQ_API_KEY = 'test-dummy-key';

  const { GET, PATCH, DELETE } = await import(
    '../src/app/api/admin/leads/route'
  );
  const { default: connectToDatabase } = await import('../src/lib/mongodb');
  await connectToDatabase();
  const col = mongoose.connection.collection('leads');

  await run('limit and cursor helpers reject invalid values', () => {
    assert(parseLeadsLimit(null) === 30, 'default 30');
    assert(parseLeadsLimit('100') === 100, 'max 100');
    assert(parseLeadsLimit('0') == null, 'zero rejected');
    assert(parseLeadsLimit('101') == null, 'over max rejected');
    assert(parseLeadsLimit('1.5') == null, 'fraction rejected');
    assert(decodeLeadsCursor('%%%') == null, 'garbage cursor');
    const encoded = encodeLeadsCursor({
      _id: '64b0f0f0f0f0f0f0f0f0f0f0',
      createdAt: new Date('2026-06-01T12:00:00.000Z'),
    });
    const decoded = decodeLeadsCursor(encoded);
    assert(decoded?.id === '64b0f0f0f0f0f0f0f0f0f0f0', 'roundtrip id');
  });

  const sizes = [0, 1, 29, 30, 31, 60, 61];
  for (const size of sizes) {
    await run(`${size} open leads paginate without gaps or duplicates`, async () => {
      await col.deleteMany({});
      await insertOpen(col, size);
      const first = await readPage(GET, '?limit=30');
      assert(first.status === 200, 'first page ok');
      assert(first.body.leads.length === Math.min(size, 30), `first page size ${size}`);
      assert(first.body.hasMore === size > 30, `hasMore for ${size}`);
      const walked = await collectAll(GET, 30);
      assert(walked.ids.length === size, `walked ${walked.ids.length} of ${size}`);
      assert(new Set(walked.ids).size === size, 'no duplicates');
      const names = (
        await col.find({}).sort({ createdAt: -1, _id: -1 }).toArray()
      ).map((doc) => String(doc._id));
      assert(walked.ids.join(',') === names.join(','), 'stable createdAt/_id order');
    });
  }

  await run('1000 leads keep stable order across pages', async () => {
    await col.deleteMany({});
    await insertOpen(col, 1000);
    const walked = await collectAll(GET, 30);
    assert(walked.ids.length === 1000, 'all 1000 returned');
    assert(new Set(walked.ids).size === 1000, 'no duplicates in 1000');
    assert(walked.pages === Math.ceil(1000 / 30), `pages ${walked.pages}`);
  });

  await run('identical createdAt values still sort by _id DESC', async () => {
    await col.deleteMany({});
    const stamp = new Date('2026-07-01T10:00:00.000Z');
    const docs = Array.from({ length: 5 }, (_, i) =>
      openLead(i, { createdAt: stamp, name: `Same ${i}` }),
    );
    await col.insertMany(docs);
    const walked = await collectAll(GET, 2);
    const expected = (
      await col.find({}).sort({ createdAt: -1, _id: -1 }).toArray()
    ).map((doc) => String(doc._id));
    assert(walked.ids.join(',') === expected.join(','), 'tie broken by _id');
  });

  await run('legacy leads without status stay visible', async () => {
    await col.deleteMany({});
    await col.insertMany([
      openLead(1, { status: undefined, name: 'No status' }),
      { ...openLead(2), status: null, name: 'Null status' },
      openLead(3, { status: 'Конвертовано', name: 'Closed' }),
    ]);
    await col.updateOne({ name: 'No status' }, { $unset: { status: 1 } });
    const { body } = await readPage(GET, '?limit=30');
    const names = body.leads.map((lead) => lead.name).sort();
    assert(names.includes('No status'), 'missing status kept');
    assert(names.includes('Null status'), 'null status kept');
    assert(!names.includes('Closed'), 'converted hidden');
    assert(
      body.leads.every((lead) => lead.status === 'Новий' || lead.status === 'В роботі'),
      'serialized open status',
    );
  });

  await run('documents without createdAt are not lost', async () => {
    await col.deleteMany({});
    await insertOpen(col, 3);
    await col.insertMany([
      {
        name: 'No date A',
        contact: '380501111111',
        status: 'Новий',
      },
      {
        name: 'No date B',
        contact: '380502222222',
        status: 'В роботі',
      },
    ]);
    const walked = await collectAll(GET, 2);
    assert(walked.ids.length === 5, `got ${walked.ids.length}`);
    const names = (
      await col.find({ _id: { $in: walked.ids.map((id) => new mongoose.Types.ObjectId(id)) } }).toArray()
    ).map((doc) => doc.name);
    assert(names.includes('No date A') && names.includes('No date B'), 'undated kept');
    const lastTwo = await col
      .find({ name: { $in: ['No date A', 'No date B'] } })
      .sort({ _id: -1 })
      .toArray();
    assert(
      walked.ids.slice(-2).join(',') === lastTwo.map((doc) => String(doc._id)).join(','),
      'undated trail by _id DESC',
    );
  });

  await run('insert between requests does not duplicate later pages', async () => {
    await col.deleteMany({});
    await insertOpen(col, 40);
    const first = await readPage(GET, '?limit=30');
    await col.insertOne(openLead(9999, { name: 'Brand new' }));
    const second = await readPage(
      GET,
      `?limit=30&cursor=${encodeURIComponent(first.body.nextCursor || '')}`,
    );
    const ids = [...first.body.leads, ...second.body.leads].map((lead) => lead._id);
    assert(new Set(ids).size === ids.length, 'no duplicates after insert');
    assert(
      !second.body.leads.some((lead) => lead.name === 'Brand new'),
      'newer insert stays off the later page',
    );
    const refreshed = await readPage(GET, '?limit=30');
    assert(refreshed.body.leads[0]?.name === 'Brand new', 'refresh shows new lead first');
  });

  await run('delete between requests does not skip remaining leads', async () => {
    await col.deleteMany({});
    await insertOpen(col, 40);
    const first = await readPage(GET, '?limit=30');
    const victim = await col.find({}).sort({ createdAt: 1, _id: 1 }).limit(1).next();
    assert(victim, 'oldest exists');
    await col.deleteOne({ _id: victim!._id });
    const walked = await collectAll(GET, 30);
    assert(walked.ids.length === 39, `remaining ${walked.ids.length}`);
    assert(!walked.ids.includes(String(victim!._id)), 'deleted absent');
    const second = await readPage(
      GET,
      `?limit=30&cursor=${encodeURIComponent(first.body.nextCursor || '')}`,
    );
    assert(
      second.body.leads.every((lead) => lead._id !== String(victim!._id)),
      'deleted not on later page',
    );
  });

  await run('invalid cursor and oversized limit return 400', async () => {
    const badCursor = await readPage(GET, '?cursor=not-a-cursor');
    assert(badCursor.status === 400, 'bad cursor 400');
    const badLimit = await readPage(GET, '?limit=101');
    assert(badLimit.status === 400, 'limit 101 is 400');
    const zero = await readPage(GET, '?limit=0');
    assert(zero.status === 400, 'limit 0 is 400');
  });

  await run('admin payload strips service fields', async () => {
    await col.deleteMany({});
    await insertOpen(col, 1);
    const { body } = await readPage(GET, '?limit=30');
    const lead = body.leads[0] as LeadRow;
    assert(!('notifyLeadText' in lead), 'notifyLeadText hidden');
    assert(!('notifyAgentText' in lead), 'notifyAgentText hidden');
    assert(!('idempotencyKey' in lead), 'idempotencyKey hidden');
  });

  await run('PATCH and DELETE still work after paging', async () => {
    await col.deleteMany({});
    await insertOpen(col, 35);
    const first = await readPage(GET, '?limit=30');
    const target = first.body.leads[0];
    const patched = await PATCH(
      new Request('http://localhost/api/admin/leads', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: target._id, status: 'В роботі' }),
      }),
    );
    assert(patched.status === 200, 'patch ok');
    const deleted = await DELETE(
      new Request(`http://localhost/api/admin/leads?id=${target._id}`, {
        method: 'DELETE',
      }),
    );
    assert(deleted.status === 200, 'delete ok');
    const walked = await collectAll(GET, 30);
    assert(!walked.ids.includes(target._id), 'deleted lead stays gone');
    assert(walked.ids.length === 34, `left ${walked.ids.length}`);
  });

  await run('50000 leads stay within page limits', async () => {
    await col.deleteMany({});
    await insertOpen(col, 50_000);
    const first = await readPage(GET, '');
    assert(first.status === 200, 'default page ok');
    assert(first.body.leads.length === 30, 'default page is 30');
    assert(first.body.hasMore === true, 'has more after 30');
    const hundred = await readPage(GET, '?limit=100');
    assert(hundred.body.leads.length === 100, 'max page is 100');
    const walked = await collectAll(GET, 100);
    assert(walked.ids.length === 50_000, `walked ${walked.ids.length}`);
    assert(new Set(walked.ids).size === 50_000, 'no duplicates in 50000');
  });

  await run('retry after a validation error still loads leads', async () => {
    const bad = await readPage(GET, '?cursor=bad');
    assert(bad.status === 400, 'error first');
    const ok = await readPage(GET, '?limit=30');
    assert(ok.status === 200, 'retry succeeds');
    assert(ok.body.leads.length === 30, 'retry returns a page');
  });

  await run('unavailable Mongo returns 503', async () => {
    await mongoose.disconnect();
    await replset.stop();
    const { status } = await readPage(GET, '?limit=30');
    assert(status === 503, `expected 503, got ${status}`);
  });

  console.log(`${passed}/20 passed`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
