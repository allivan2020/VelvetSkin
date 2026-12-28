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
import {
  applyLeadDeleteOutcome,
  applyUnknownDeleteSync,
  leadDeleteOutcomeFromNetwork,
  leadDeleteOutcomeFromStatus,
  parseLeadCreatedAt,
  parseLeadStateResponseText,
  reconcileUnknownDeleteCheck,
  restoreLeadAtIndex,
} from '../src/lib/leads-list-state';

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
  const { POST: ACCEPT } = await import(
    '../src/app/api/admin/leads/accept/route'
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
    assert(decodeLeadsCursor(`${encoded}!`) == null, 'trailing bang rejected');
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

  await run('F1 delete rollback keeps original order for temporary errors', () => {
    const leads = [{ _id: 'A' }, { _id: 'B' }, { _id: 'C' }];
    const lead = leads[0];
    const afterOptimistic = leads.filter((item) => item._id !== lead._id);
    assert(
      applyLeadDeleteOutcome(afterOptimistic, lead, 0, 'restore')
        .map((item) => item._id)
        .join(',') === 'A,B,C',
      '503 restores A to the original place',
    );
    assert(leadDeleteOutcomeFromStatus(503) === 'restore', '503 restores');
    assert(leadDeleteOutcomeFromStatus(500) === 'restore', '500 restores');
    assert(
      applyLeadDeleteOutcome(afterOptimistic, lead, 0, 'restore').filter(
        (item) => item._id === 'A',
      ).length === 1,
      'restore does not duplicate',
    );
  });

  await run('F1 409 and 404 do not return a processed lead to the open list', () => {
    const leads = [{ _id: 'A' }, { _id: 'B' }, { _id: 'C' }];
    const lead = leads[0];
    const afterOptimistic = leads.filter((item) => item._id !== lead._id);
    assert(leadDeleteOutcomeFromStatus(409) === 'removed', '409 stays removed');
    assert(leadDeleteOutcomeFromStatus(404) === 'removed', '404 stays removed');
    assert(
      applyLeadDeleteOutcome(afterOptimistic, lead, 0, 'removed')
        .map((item) => item._id)
        .join(',') === 'B,C',
      'processed lead stays gone',
    );
  });

  await run('F1 unknown network delete result does not restore the lead', () => {
    const leads = [{ _id: 'A' }, { _id: 'B' }, { _id: 'C' }];
    const lead = leads[0];
    const afterOptimistic = leads.filter((item) => item._id !== lead._id);
    assert(leadDeleteOutcomeFromNetwork() === 'unknown', 'network is unknown');
    assert(
      applyLeadDeleteOutcome(afterOptimistic, lead, 0, 'unknown')
        .map((item) => item._id)
        .join(',') === 'B,C',
      'uncertain delete stays removed',
    );
    const stale = [...afterOptimistic, lead];
    const removed = new Set(['A']);
    assert(
      stale.filter((item) => !removed.has(item._id)).map((item) => item._id).join(',') ===
        'B,C',
      'stale response cannot revive a processed lead',
    );
    assert(
      reconcileUnknownDeleteCheck({
        networkError: true,
        expectedId: 'A',
      }) === 'pending',
      'failed check stays pending',
    );
  });

  await run('F1 real DELETE returns 409 for accepted and 404 for missing', async () => {
    await col.deleteMany({});
    await insertOpen(col, 3);
    const first = await readPage(GET, '?limit=30');
    const accepted = first.body.leads[0];
    const missing = first.body.leads[1];
    await col.updateOne(
      { _id: new mongoose.Types.ObjectId(accepted._id) },
      { $set: { status: 'Конвертовано' } },
    );
    const conflict = await DELETE(
      new Request(`http://localhost/api/admin/leads?id=${accepted._id}`, {
        method: 'DELETE',
      }),
    );
    assert(conflict.status === 409, `accepted delete ${conflict.status}`);
    await col.deleteOne({ _id: new mongoose.Types.ObjectId(missing._id) });
    const gone = await DELETE(
      new Request(`http://localhost/api/admin/leads?id=${missing._id}`, {
        method: 'DELETE',
      }),
    );
    assert(gone.status === 404, `missing delete ${gone.status}`);
  });

  await run('F2 mixed createdAt types paginate without gaps or duplicates', async () => {
    await col.deleteMany({});
    const date = new Date('2026-01-02T00:00:00.000Z');
    await col.insertMany([
      { name: 'A', contact: '1', status: 'Новий', createdAt: date },
      { name: 'B', contact: '2', status: 'Новий', createdAt: date },
      {
        name: 'C',
        contact: '3',
        status: 'Новий',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      { name: 'D', contact: '4', status: 'Новий', createdAt: null },
      { name: 'E', contact: '5', status: 'Новий' },
    ]);
    const first = await readPage(GET, '?limit=2');
    assert(first.body.leads.map((lead) => lead.name).join(',') === 'B,A', 'page 1 dates');
    const second = await readPage(
      GET,
      `?limit=2&cursor=${encodeURIComponent(first.body.nextCursor || '')}`,
    );
    assert(
      second.body.leads.some((lead) => lead.name === 'C'),
      'string createdAt is not skipped',
    );
    const walked = await collectAll(GET, 2);
    assert(walked.ids.length === 5, `walked ${walked.ids.length}`);
    assert(new Set(walked.ids).size === 5, 'no duplicates in mixed types');
    const names = (
      await col
        .find({ _id: { $in: walked.ids.map((id) => new mongoose.Types.ObjectId(id)) } })
        .toArray()
    ).map((doc) => doc.name);
    assert(names.includes('C'), 'C kept');
    for (const limit of [1, 2, 3, 5]) {
      const again = await collectAll(GET, limit);
      assert(again.ids.length === 5, `limit ${limit} walked ${again.ids.length}`);
      assert(new Set(again.ids).size === 5, `limit ${limit} unique`);
    }
  });

  await run('F2 identical string dates and type-boundary cursor stay stable', async () => {
    await col.deleteMany({});
    await col.insertMany([
      {
        name: 'Date lead',
        contact: '1',
        status: 'Новий',
        createdAt: new Date('2026-03-01T00:00:00.000Z'),
      },
      {
        name: 'String A',
        contact: '2',
        status: 'Новий',
        createdAt: '2026-02-01T00:00:00.000Z',
      },
      {
        name: 'String B',
        contact: '3',
        status: 'Новий',
        createdAt: '2026-02-01T00:00:00.000Z',
      },
      {
        name: 'Bad date',
        contact: '4',
        status: 'Новий',
        createdAt: 'not-a-date',
      },
    ]);
    const first = await readPage(GET, '?limit=1');
    assert(first.body.leads[0]?.name === 'Date lead', 'date phase first');
    const decoded = decodeLeadsCursor(first.body.nextCursor || '');
    assert(decoded?.kind === 'date', 'boundary cursor stays a date cursor');
    const walked = await collectAll(GET, 1);
    assert(walked.ids.length === 4, `walked ${walked.ids.length}`);
    assert(new Set(walked.ids).size === 4, 'no duplicates across type boundary');
    const names = (
      await col
        .find({ _id: { $in: walked.ids.map((id) => new mongoose.Types.ObjectId(id)) } })
        .toArray()
    ).map((doc) => doc.name);
    assert(names.includes('Bad date'), 'invalid date string kept');
    assert(parseLeadCreatedAt('not-a-date') == null, 'invalid date does not throw');
  });

  await run('F3 damaged cursors return 400', async () => {
    await col.deleteMany({});
    await insertOpen(col, 3);
    const first = await readPage(GET, '?limit=1');
    assert(first.body.nextCursor, 'cursor issued');
    const good = first.body.nextCursor || '';
    const bang = await readPage(
      GET,
      `?limit=1&cursor=${encodeURIComponent(`${good}!`)}`,
    );
    assert(bang.status === 400, `bang cursor ${bang.status}`);
    const padded = await readPage(
      GET,
      `?limit=1&cursor=${encodeURIComponent(`${good}=`)}`,
    );
    assert(padded.status === 400, `padded cursor ${padded.status}`);
    const extra = Buffer.from(
      JSON.stringify({
        t: '2026-06-01T12:00:00.000Z',
        id: '64b0f0f0f0f0f0f0f0f0f0f0',
        extra: true,
      }),
      'utf8',
    ).toString('base64url');
    const extraRes = await readPage(
      GET,
      `?limit=1&cursor=${encodeURIComponent(extra)}`,
    );
    assert(extraRes.status === 400, `extra field ${extraRes.status}`);
    const badDate = Buffer.from(
      JSON.stringify({ t: 'yesterday', id: '64b0f0f0f0f0f0f0f0f0f0f0' }),
      'utf8',
    ).toString('base64url');
    const badDateRes = await readPage(
      GET,
      `?limit=1&cursor=${encodeURIComponent(badDate)}`,
    );
    assert(badDateRes.status === 400, `invalid date ${badDateRes.status}`);
    const badId = Buffer.from(
      JSON.stringify({ t: '2026-06-01T12:00:00.000Z', id: 'not-an-id' }),
      'utf8',
    ).toString('base64url');
    const badIdRes = await readPage(
      GET,
      `?limit=1&cursor=${encodeURIComponent(badId)}`,
    );
    assert(badIdRes.status === 400, `invalid id ${badIdRes.status}`);
    const stillOk = await readPage(
      GET,
      `?limit=1&cursor=${encodeURIComponent(good)}`,
    );
    assert(stillOk.status === 200, 'original cursor still works');
  });

  async function readLeadState(id: string) {
    const res = await GET(
      new Request(`http://localhost/api/admin/leads?id=${id}`),
    );
    const body = (await res.json()) as {
      lead?: LeadRow & { status?: string };
      open?: boolean;
      error?: string;
    };
    return { status: res.status, body };
  }

  await run('R1 GET by id reports open, closed, missing, and hides service fields', async () => {
    await col.deleteMany({});
    await insertOpen(col, 2);
    const first = await readPage(GET, '?limit=30');
    const openLead = first.body.leads[0];
    const closedLead = first.body.leads[1];
    const openState = await readLeadState(openLead._id);
    assert(openState.status === 200, 'open lookup 200');
    assert(openState.body.open === true, 'open lead flagged');
    assert(!('notifyLeadText' in (openState.body.lead || {})), 'service field hidden');
    await col.updateOne(
      { _id: new mongoose.Types.ObjectId(closedLead._id) },
      { $set: { status: 'Відмова' } },
    );
    const closedState = await readLeadState(closedLead._id);
    assert(closedState.status === 200, 'closed lookup 200');
    assert(closedState.body.open === false, 'rejected lead is not open');
    const missing = await readLeadState('64b0f0f0f0f0f0f0f0f0f0f0');
    assert(missing.status === 404, 'missing lookup 404');
  });

  await run('R1 network drop before DELETE restores the still-open lead', async () => {
    await col.deleteMany({});
    await insertOpen(col, 1);
    const first = await readPage(GET, '?limit=30');
    const lead = first.body.leads[0];
    const crmAfterDrop = applyLeadDeleteOutcome([], lead, 0, 'unknown');
    assert(crmAfterDrop.length === 0, 'optimistic hide');
    const state = await readLeadState(lead._id);
    const result = reconcileUnknownDeleteCheck({
      status: state.status,
      body: state.body,
      expectedId: lead._id,
    });
    assert(result === 'restore', 'still open after failed DELETE');
    const synced = applyUnknownDeleteSync(crmAfterDrop, lead, 0, result);
    assert(synced.map((item) => item._id).join(',') === lead._id, 'lead restored');
    assert(synced.length === 1, 'no duplicate after restore');
  });

  await run('R1 network drop after successful DELETE keeps the lead gone', async () => {
    await col.deleteMany({});
    await insertOpen(col, 1);
    const first = await readPage(GET, '?limit=30');
    const lead = first.body.leads[0];
    const deleted = await DELETE(
      new Request(`http://localhost/api/admin/leads?id=${lead._id}`, {
        method: 'DELETE',
      }),
    );
    assert(deleted.status === 200, 'delete succeeded');
    const state = await readLeadState(lead._id);
    const result = reconcileUnknownDeleteCheck({
      status: state.status,
      expectedId: lead._id,
    });
    assert(result === 'removed', 'deleted lead stays gone');
    const synced = applyUnknownDeleteSync([], lead, 0, result);
    assert(synced.length === 0, 'CRM stays empty');
  });

  await run('R1 unavailable state check stays pending and retry restores after recovery', async () => {
    await col.deleteMany({});
    await insertOpen(col, 1);
    const first = await readPage(GET, '?limit=30');
    const lead = first.body.leads[0];
    const pending = reconcileUnknownDeleteCheck({
      status: 503,
      expectedId: lead._id,
    });
    assert(pending === 'pending', '503 check stays pending');
    const stillHidden = applyUnknownDeleteSync([], lead, 0, pending);
    assert(stillHidden.length === 0, 'pending check does not restore blindly');
    const recovered = await readLeadState(lead._id);
    const result = reconcileUnknownDeleteCheck({
      status: recovered.status,
      body: recovered.body,
      expectedId: lead._id,
    });
    const synced = applyUnknownDeleteSync(stillHidden, lead, 0, result);
    assert(result === 'restore', 'retry sees open lead');
    assert(synced.length === 1, 'retry restores lead');
  });

  await run('R1 accept or delete in another tab does not restore the lead', async () => {
    await col.deleteMany({});
    await insertOpen(col, 2);
    const first = await readPage(GET, '?limit=30');
    const accepted = first.body.leads[0];
    const deleted = first.body.leads[1];
    const acceptRes = await ACCEPT(
      new Request('http://localhost/api/admin/leads/accept', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: accepted._id,
          date: '2026-12-28',
          time: '11:00',
        }),
      }),
    );
    assert(acceptRes.status === 200, `accept ${acceptRes.status}`);
    const acceptedState = await readLeadState(accepted._id);
    assert(
      reconcileUnknownDeleteCheck({
        status: acceptedState.status,
        body: acceptedState.body,
        expectedId: accepted._id,
      }) === 'removed',
      'accepted elsewhere stays gone',
    );
    const deleteRes = await DELETE(
      new Request(`http://localhost/api/admin/leads?id=${deleted._id}`, {
        method: 'DELETE',
      }),
    );
    assert(deleteRes.status === 200, 'deleted elsewhere');
    const deletedState = await readLeadState(deleted._id);
    assert(
      reconcileUnknownDeleteCheck({
        status: deletedState.status,
        expectedId: deleted._id,
      }) === 'removed',
      'deleted elsewhere stays gone',
    );
  });

  await run('R1 restore keeps third-page position and does not duplicate', () => {
    const leads = Array.from({ length: 75 }, (_, i) => ({
      _id: `L${String(i + 1).padStart(2, '0')}`,
    }));
    const lead = leads[60];
    const afterOptimistic = leads.filter((item) => item._id !== lead._id);
    const restored = restoreLeadAtIndex(afterOptimistic, lead, 60);
    assert(restored[60]?._id === lead._id, 'third page index kept');
    assert(restored.length === 75, 'no duplicate on restore');
    const again = restoreLeadAtIndex(restored, lead, 60);
    assert(again.length === 75, 'second restore stays unique');
  });

  await run('R2 malformed lead-state responses stay pending', () => {
    const expectedId = '64b0f0f0f0f0f0f0f0f0f0f0';
    const truncated = parseLeadStateResponseText('{"lead":{"_id":"64b0f0f0f0f0f0f0f0f0f0f0"},"open":');
    assert(truncated.parseError, 'truncated JSON is a parse error');
    assert(
      reconcileUnknownDeleteCheck({
        status: 200,
        parseError: truncated.parseError,
        expectedId,
      }) === 'pending',
      'truncated JSON stays pending',
    );
    assert(
      reconcileUnknownDeleteCheck({
        status: 200,
        body: {},
        expectedId,
      }) === 'pending',
      'empty object stays pending',
    );
    assert(
      reconcileUnknownDeleteCheck({
        status: 200,
        body: { open: null, lead: { _id: expectedId } },
        expectedId,
      }) === 'pending',
      'open null stays pending',
    );
    assert(
      reconcileUnknownDeleteCheck({
        status: 200,
        body: { open: 'false', lead: { _id: expectedId } },
        expectedId,
      }) === 'pending',
      'open string stays pending',
    );
    assert(
      reconcileUnknownDeleteCheck({
        status: 200,
        body: { open: true },
        expectedId,
      }) === 'pending',
      'open true without lead stays pending',
    );
    assert(
      reconcileUnknownDeleteCheck({
        status: 200,
        body: { open: true, lead: { _id: '64b0f0f0f0f0f0f0f0f0f0f1' } },
        expectedId,
      }) === 'pending',
      'foreign id stays pending',
    );
    assert(
      reconcileUnknownDeleteCheck({
        status: 200,
        body: { open: false, lead: { _id: expectedId } },
        expectedId,
      }) === 'removed',
      'explicit open false is removed',
    );
    assert(
      reconcileUnknownDeleteCheck({
        status: 200,
        body: { open: true, lead: { _id: expectedId } },
        expectedId,
      }) === 'restore',
      'valid open lead restores',
    );
  });

  await run('R2 retry after a malformed check restores the still-open lead', async () => {
    await col.deleteMany({});
    await insertOpen(col, 1);
    const first = await readPage(GET, '?limit=30');
    const lead = first.body.leads[0];
    const pending = reconcileUnknownDeleteCheck({
      status: 200,
      parseError: true,
      expectedId: lead._id,
    });
    assert(pending === 'pending', 'malformed check stays pending');
    const hidden = applyUnknownDeleteSync([], lead, 0, pending);
    assert(hidden.length === 0, 'malformed check does not restore blindly');
    const recovered = await readLeadState(lead._id);
    const result = reconcileUnknownDeleteCheck({
      status: recovered.status,
      body: recovered.body,
      expectedId: lead._id,
    });
    const synced = applyUnknownDeleteSync(hidden, lead, 0, result);
    assert(result === 'restore', 'retry sees open lead');
    assert(synced.length === 1, 'retry restores lead');
    assert(synced[0]?._id === lead._id, 'retry restores the same lead');
  });

  await run('unavailable Mongo returns 503', async () => {
    await mongoose.disconnect();
    await replset.stop();
    const { status } = await readPage(GET, '?limit=30');
    assert(status === 503, `expected 503, got ${status}`);
  });

  console.log(`${passed}/${passed} passed`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
