/**
 * Isolated VS-05.2b regression: CRM clients cursor pagination and calendar reads.
 * MongoMemoryReplSet + real admin route handlers.
 * Does not use production Mongo, Atlas, Vercel, or real notifications.
 */
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { NextRequest } from 'next/server';
import {
  decodeClientsCursor,
  encodeClientsCursor,
  escapeRegex,
  isPhoneSearchQuery,
  parseClientsLimit,
  parseClientsSearch,
  parseClientsSort,
} from '../src/lib/clients-pagination';
import {
  clientUpdatesPersisted,
  interpretPatchResponse,
  mergeClientsById,
  parseClientStateResponseText,
  reconcileUnknownClientCheck,
} from '../src/lib/clients-list-state';
import {
  addDaysToDateStr,
  localTodayStr,
  weekDates,
} from '../src/lib/appointments';

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

let passed = 0;

async function run(name: string, fn: () => Promise<void> | void) {
  await fn();
  passed += 1;
  console.log(`PASS ${name}`);
}

type ClientRow = {
  _id: string;
  name: string;
  phone?: string;
  telegram?: string;
  source?: string;
  nextAppointment?: string;
  nextAppointmentTime?: string;
  nextAppointmentService?: string;
  updatedAt?: string;
  generalNotes?: string;
  visits?: unknown[];
};

type Page = {
  clients: ClientRow[];
  nextCursor: string | null;
  hasMore: boolean;
  total: number;
  upcoming: ClientRow[];
  error?: string;
};

function clientDoc(i: number, extra: Record<string, unknown> = {}) {
  const updatedAt = new Date(Date.UTC(2026, 5, 1, 12, 0, 0) + i * 1000);
  return {
    name: `Клієнт ${String(i).padStart(5, '0')}`,
    phone: `+38050${String(1000000 + (i % 1000000)).slice(-7)}`,
    telegram: i % 11 === 0 ? `@tg${i}` : '',
    source: i % 2 === 0 ? 'Instagram' : 'Сайт',
    visits: [{ date: '10.04.2026', zones: ['Пахви'], notes: '', price: 0 }],
    generalNotes: '',
    nextAppointment: '',
    nextAppointmentTime: '',
    nextAppointmentService: '',
    createdAt: updatedAt,
    updatedAt,
    ...extra,
  };
}

async function insertClients(
  col: mongoose.mongo.Collection,
  count: number,
  start = 0,
  extra: (i: number) => Record<string, unknown> = () => ({}),
) {
  if (count <= 0) return;
  const batch = 1000;
  for (let offset = 0; offset < count; offset += batch) {
    const docs = [];
    for (let i = offset; i < Math.min(count, offset + batch); i += 1) {
      docs.push(clientDoc(start + i, extra(start + i)));
    }
    await col.insertMany(docs, { ordered: false });
  }
}

async function readPage(
  GET: (req: Request) => Promise<Response>,
  query = '',
): Promise<{ status: number; body: Page }> {
  const res = await GET(new Request(`http://localhost/api/admin/clients${query}`));
  const body = (await res.json()) as Page;
  return { status: res.status, body };
}

async function collectAll(
  GET: (req: Request) => Promise<Response>,
  query: string,
  limit = 30,
) {
  const ids: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  for (;;) {
    const params = new URLSearchParams(query.startsWith('?') ? query.slice(1) : query);
    params.set('limit', String(limit));
    if (cursor) params.set('cursor', cursor);
    const { status, body } = await readPage(GET, `?${params.toString()}`);
    assert(status === 200, `page status ${status}`);
    pages += 1;
    for (const client of body.clients) ids.push(String(client._id));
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

async function main() {
  const replset = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  process.env.MONGODB_URI = replset.getUri();
  process.env.TELEGRAM_BOT_TOKEN = 'test-token';
  process.env.TELEGRAM_CHAT_ID = '1000';
  process.env.GROQ_API_KEY = 'test-dummy-key';
  process.env.CALENDAR_FEED_TOKEN = 'vs052b-calendar-feed-token';

  const { GET, PATCH, DELETE } = await import(
    '../src/app/api/admin/clients/route'
  );
  const { GET: ALIAS_GET } = await import('../src/app/api/clients/route');
  const { GET: WEEK_GET } = await import(
    '../src/app/api/admin/calendar/appointments/route'
  );
  const { GET: FEED_GET } = await import('../src/app/api/calendar/feed/route');
  const { loadReminders } = await import('../src/lib/reminders');
  const { default: connectToDatabase } = await import('../src/lib/mongodb');
  await connectToDatabase();
  const col = mongoose.connection.collection('clients');

  await run('limit, sort and search helpers reject invalid values', () => {
    assert(parseClientsLimit(null) === 30, 'default limit');
    assert(parseClientsLimit('100') === 100, 'max limit');
    assert(parseClientsLimit('101') == null, 'limit 101 rejected');
    assert(parseClientsLimit('0') == null, 'limit 0 rejected');
    assert(parseClientsSort(null) === 'newest', 'default sort');
    assert(parseClientsSort('upcoming') === 'upcoming', 'upcoming sort');
    assert(parseClientsSort('name') == null, 'unknown sort rejected');
    assert(parseClientsSearch('  abc  ') === 'abc', 'search trim');
    assert(parseClientsSearch('x'.repeat(101)) == null, 'long search rejected');
    assert(escapeRegex('.*+?') === '\\.\\*\\+\\?', 'regex escaped');
  });

  const sizes = [0, 1, 29, 30, 31, 60, 61];
  for (const size of sizes) {
    await run(`${size} clients paginate without gaps or duplicates`, async () => {
      await col.deleteMany({});
      await insertClients(col, size);
      const first = await readPage(GET, '?limit=30');
      assert(first.status === 200, 'first page ok');
      assert(first.body.clients.length === Math.min(size, 30), `first page size ${size}`);
      assert(first.body.hasMore === size > 30, `hasMore for ${size}`);
      assert(first.body.total === size, `total ${size}`);
      const walked = await collectAll(GET, '?sort=newest', 30);
      assert(walked.ids.length === size, `walked ${walked.ids.length} of ${size}`);
      assert(new Set(walked.ids).size === size, 'no duplicates');
    });
  }

  await run('1000 clients keep stable newest order across pages', async () => {
    await col.deleteMany({});
    await insertClients(col, 1000);
    const walked = await collectAll(GET, '?sort=newest', 30);
    assert(walked.ids.length === 1000, '1000 walked');
    assert(new Set(walked.ids).size === 1000, '1000 unique');
    const first = await readPage(GET, '?limit=30');
    assert(first.body.clients[0]?.name === 'Клієнт 00999', 'newest first');
  });

  await run('identical updatedAt values still sort by _id DESC', async () => {
    await col.deleteMany({});
    const stamp = new Date('2026-06-01T12:00:00.000Z');
    await insertClients(col, 5, 0, () => ({ updatedAt: stamp }));
    const walked = await collectAll(GET, '?sort=newest', 2);
    const docs = await col.find({}).sort({ updatedAt: -1, _id: -1 }).toArray();
    assert(
      walked.ids.join(',') === docs.map((doc) => String(doc._id)).join(','),
      'stable _id order',
    );
  });

  await run('missing and string updatedAt documents are not lost', async () => {
    await col.deleteMany({});
    await insertClients(col, 3);
    await col.insertMany([
      clientDoc(10, { updatedAt: '2026-06-02T00:00:00.000Z', name: 'String Date' }),
      (() => {
        const doc = clientDoc(11, { name: 'No Date' });
        delete (doc as { updatedAt?: unknown }).updatedAt;
        return doc;
      })(),
    ]);
    const walked = await collectAll(GET, '?sort=newest', 2);
    assert(walked.ids.length === 5, 'all date types kept');
    const names = (
      await Promise.all(
        walked.ids.map(async (id) => {
          const doc = await col.findOne({ _id: new mongoose.Types.ObjectId(id) });
          return doc?.name;
        }),
      )
    ).join(',');
    assert(names.includes('String Date'), 'string date kept');
    assert(names.includes('No Date'), 'undated kept');
  });

  await run('search finds client 50000, telegram, source and special chars', async () => {
    await col.deleteMany({});
    await insertClients(col, 80);
    await col.insertMany([
      clientDoc(50000, {
        name: 'Клієнт 50000',
        telegram: '@special_user',
        source: 'Instagram Ads',
        phone: '+380671112233',
        updatedAt: new Date('2020-01-01T00:00:00.000Z'),
      }),
      clientDoc(50001, {
        name: 'Regex .*+?',
        phone: '+380500000001',
        telegram: '',
        source: 'Сайт',
      }),
    ]);
    const byName = await readPage(GET, `?q=${encodeURIComponent('Клієнт 50000')}`);
    assert(byName.body.clients.some((c) => c.name === 'Клієнт 50000'), 'found 50000');
    const byTg = await readPage(GET, `?q=${encodeURIComponent('@special_user')}`);
    assert(byTg.body.clients.some((c) => c.telegram === '@special_user'), 'telegram');
    const bySource = await readPage(GET, `?q=${encodeURIComponent('instagram ads')}`);
    assert(
      bySource.body.clients.some((c) => c.source === 'Instagram Ads'),
      'source case-insensitive',
    );
    const byPhone = await readPage(GET, `?q=${encodeURIComponent('067111')}`);
    assert(byPhone.body.clients.some((c) => c.phone === '+380671112233'), 'partial phone');
    const special = await readPage(GET, `?q=${encodeURIComponent('.*+?')}`);
    assert(special.status === 200, 'special chars 200');
    assert(
      special.body.clients.length === 1 && special.body.clients[0]?.name === 'Regex .*+?',
      'literal special chars',
    );
    const firstPage = await readPage(GET, '?limit=30');
    assert(
      !firstPage.body.clients.some((c) => c.name === 'Клієнт 50000'),
      '50000 is beyond first page',
    );
  });

  await run('cursor must match active search and sort', async () => {
    await col.deleteMany({});
    await insertClients(col, 40);
    const first = await readPage(GET, '?limit=30&sort=newest');
    assert(first.body.nextCursor, 'cursor present');
    const mismatched = await readPage(
      GET,
      `?limit=30&sort=upcoming&cursor=${encodeURIComponent(first.body.nextCursor || '')}`,
    );
    assert(mismatched.status === 400, 'sort mismatch 400');
    const searchMismatch = await readPage(
      GET,
      `?limit=30&q=abc&cursor=${encodeURIComponent(first.body.nextCursor || '')}`,
    );
    assert(searchMismatch.status === 400, 'search mismatch 400');
  });

  await run('upcoming sort keeps unbooked clients after booked ones', async () => {
    await col.deleteMany({});
    await insertClients(col, 4, 0, (i) =>
      i < 2
        ? {
            nextAppointment: i === 0 ? '2026-12-30' : '2026-12-29',
            nextAppointmentTime: i === 0 ? '' : '09:00',
            nextAppointmentService: 'Пахви',
          }
        : {},
    );
    const walked = await collectAll(GET, '?sort=upcoming', 2);
    const docs = await Promise.all(
      walked.ids.map((id) => col.findOne({ _id: new mongoose.Types.ObjectId(id) })),
    );
    assert(docs[0]?.nextAppointment === '2026-12-29', 'earlier booked first');
    assert(docs[1]?.nextAppointment === '2026-12-30', 'default 10:00 after 09:00');
    assert(!docs[2]?.nextAppointment, 'unbooked after booked');
    const first = await readPage(GET, '?limit=30&sort=upcoming');
    assert(first.body.upcoming.length === 2, 'upcoming preview independent');
    assert(first.body.upcoming[0]?.nextAppointment === '2026-12-29', 'preview order');
  });

  await run('insert and delete between pages do not duplicate remaining clients', async () => {
    await col.deleteMany({});
    await insertClients(col, 40);
    const first = await readPage(GET, '?limit=30');
    const victim = first.body.clients[5];
    await col.deleteOne({ _id: new mongoose.Types.ObjectId(victim._id) });
    await col.insertOne(
      clientDoc(99, {
        name: 'Новий між сторінками',
        updatedAt: new Date('2026-12-01T00:00:00.000Z'),
      }),
    );
    const second = await readPage(
      GET,
      `?limit=30&cursor=${encodeURIComponent(first.body.nextCursor || '')}`,
    );
    const ids = [...first.body.clients, ...second.body.clients].map((c) => c._id);
    assert(new Set(ids).size === ids.length, 'no duplicate after insert/delete');
    assert(!second.body.clients.some((c) => c._id === victim._id), 'deleted absent later');
  });

  await run('updating a client between pages does not skip remaining documents', async () => {
    await col.deleteMany({});
    await insertClients(col, 40);
    const first = await readPage(GET, '?limit=30');
    const target = first.body.clients[0];
    const patch = await PATCH(
      new Request('http://localhost/api/admin/clients', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: target._id,
          generalNotes: 'оновлено між сторінками',
          nextAppointment: '2026-12-31',
          nextAppointmentTime: '16:00',
        }),
      }),
    );
    assert(patch.status === 200, 'patch ok');
    const second = await readPage(
      GET,
      `?limit=30&cursor=${encodeURIComponent(first.body.nextCursor || '')}`,
    );
    const laterIds = second.body.clients.map((c) => c._id);
    assert(!laterIds.includes(target._id), 'updated first-page client not repeated');
    const walked = await collectAll(GET, '?sort=newest', 30);
    assert(walked.ids.length === 40, 'all clients still reachable after update');
    assert(new Set(walked.ids).size === 40, 'no duplicates after update');
  });

  await run('invalid cursor and oversized limit return 400', async () => {
    const badCursor = await readPage(GET, '?cursor=not-a-cursor');
    assert(badCursor.status === 400, 'bad cursor 400');
    const badLimit = await readPage(GET, '?limit=101');
    assert(badLimit.status === 400, 'limit 101 is 400');
    const badSort = await readPage(GET, '?sort=name');
    assert(badSort.status === 400, 'bad sort 400');
    const encoded = encodeClientsCursor({
      sort: 'newest',
      q: '',
      doc: { _id: '64b0f0f0f0f0f0f0f0f0f0f0', updatedAt: new Date() },
    });
    assert(decodeClientsCursor(encoded)?.id === '64b0f0f0f0f0f0f0f0f0f0f0', 'roundtrip');
    assert(decodeClientsCursor(`${encoded}!`) == null, 'trailing bang rejected');
  });

  await run('alias GET /api/clients uses the same pagination contract', async () => {
    await col.deleteMany({});
    await insertClients(col, 2);
    const res = await ALIAS_GET(
      new Request('http://localhost/api/clients?limit=30'),
    );
    const body = (await res.json()) as Page;
    assert(res.status === 200, 'alias 200');
    assert(body.clients.length === 2, 'alias page');
    assert(body.total === 2, 'alias total');
  });

  await run('GET by id supports safe write reconciliation', async () => {
    await col.deleteMany({});
    await insertClients(col, 1);
    const first = await readPage(GET, '?limit=30');
    const client = first.body.clients[0];
    const found = await GET(
      new Request(`http://localhost/api/admin/clients?id=${client._id}`),
    );
    const foundBody = (await found.json()) as { client?: ClientRow };
    assert(found.status === 200, 'id lookup 200');
    assert(foundBody.client?._id === client._id, 'id lookup payload');
    const missing = await GET(
      new Request('http://localhost/api/admin/clients?id=64b0f0f0f0f0f0f0f0f0f0f0'),
    );
    assert(missing.status === 404, 'missing client 404');
    const truncated = parseClientStateResponseText('{"client":');
    assert(
      reconcileUnknownClientCheck({
        status: 200,
        parseError: truncated.parseError,
        expectedId: client._id,
      }) === 'pending',
      'malformed state stays pending',
    );
    const merged = mergeClientsById(
      [client],
      [client, { ...client, _id: 'other' }],
      new Set(),
    );
    assert(merged.length === 2, 'merge skips duplicates');
    assert(
      interpretPatchResponse({
        status: 200,
        parseError: true,
        expectedId: client._id,
        updates: { generalNotes: 'x' },
      }) === 'unknown',
      'truncated PATCH is unknown',
    );
    assert(
      interpretPatchResponse({
        status: 200,
        parseError: false,
        body: {},
        expectedId: client._id,
        updates: { generalNotes: 'x' },
      }) === 'unknown',
      'empty PATCH body is unknown',
    );
    assert(
      interpretPatchResponse({
        status: 200,
        parseError: false,
        body: { _id: 'aaaaaaaaaaaaaaaaaaaaaaaa', generalNotes: 'x' },
        expectedId: client._id,
        updates: { generalNotes: 'x' },
      }) === 'unknown',
      'foreign PATCH id is unknown',
    );
    assert(
      interpretPatchResponse({
        status: 200,
        parseError: false,
        body: { _id: client._id, generalNotes: 'saved' },
        expectedId: client._id,
        updates: { generalNotes: 'saved' },
      }) === 'saved',
      'matching PATCH body is saved',
    );
    assert(
      !clientUpdatesPersisted(
        { generalNotes: 'old' },
        { generalNotes: 'new' },
      ),
      'unsaved notes are not persisted',
    );
  });

  await run('PATCH and DELETE still work after paging', async () => {
    await col.deleteMany({});
    await insertClients(col, 35);
    const third = await collectAll(GET, '?sort=newest', 10);
    assert(third.pages >= 3, 'reached third page');
    const page3 = await readPage(GET, '?limit=10');
    let cursor = page3.body.nextCursor;
    let page = page3;
    for (let i = 0; i < 2; i += 1) {
      page = await readPage(
        GET,
        `?limit=10&cursor=${encodeURIComponent(cursor || '')}`,
      );
      cursor = page.body.nextCursor;
    }
    const target = page.body.clients[0];
    const patch = await PATCH(
      new Request('http://localhost/api/admin/clients', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: target._id, generalNotes: 'третя сторінка' }),
      }),
    );
    assert(patch.status === 200, 'third page patch');
    const stored = await col.findOne({ _id: new mongoose.Types.ObjectId(target._id) });
    assert(stored?.generalNotes === 'третя сторінка', 'notes saved');
    const del = await DELETE(
      new Request(`http://localhost/api/admin/clients?id=${target._id}`, {
        method: 'DELETE',
      }),
    );
    assert(del.status === 200, 'third page delete');
  });

  await run('50000 clients stay within page limits and search finds the last one', async () => {
    await col.deleteMany({});
    await insertClients(col, 50_000);
    const first = await readPage(GET, '?limit=30');
    assert(first.body.clients.length === 30, 'page capped');
    assert(first.body.total === 50_000, 'total 50000');
    assert(first.body.hasMore, 'has more');
    const firstNames = first.body.clients.map((c) => c.name);
    assert(!firstNames.includes('Клієнт 00000'), 'oldest client is beyond first page');
    const found = await readPage(GET, `?q=${encodeURIComponent('Клієнт 00000')}`);
    assert(
      found.body.clients.some((c) => c.name === 'Клієнт 00000'),
      'search finds client beyond first page',
    );
  });

  await run('calendar week includes client beyond first page and today slot', async () => {
    await col.deleteMany({});
    const today = localTodayStr();
    const tomorrow = addDaysToDateStr(today, 1);
    const nextWeek = addDaysToDateStr(today, 8);
    await insertClients(col, 120, 0, (i) => {
      if (i === 0) {
        return {
          name: 'Сьогоднішній клієнт',
          nextAppointment: today,
          nextAppointmentTime: '12:00',
          nextAppointmentService: 'Пахви',
        };
      }
      if (i === 1) {
        return {
          name: 'Завтрашній клієнт',
          nextAppointment: tomorrow,
          nextAppointmentTime: '',
          nextAppointmentService: 'Ноги',
        };
      }
      if (i === 119) {
        return {
          name: 'Клієнт 50000',
          updatedAt: new Date('2020-01-01T00:00:00.000Z'),
          nextAppointment: today,
          nextAppointmentTime: '18:00',
          nextAppointmentService: 'Руки',
        };
      }
      if (i === 80) {
        return {
          name: 'Наступний тиждень',
          nextAppointment: nextWeek,
          nextAppointmentTime: '11:00',
          nextAppointmentService: 'Пахви',
        };
      }
      if (i < 110) {
        return {
          nextAppointment: today,
          nextAppointmentTime: '10:00',
          nextAppointmentService: 'Пахви',
        };
      }
      return {};
    });

    const firstClients = await readPage(GET, '?limit=30');
    assert(
      !firstClients.body.clients.some((c) => c.name === 'Клієнт 50000'),
      'calendar client is beyond first clients page',
    );
    const days = weekDates(today);
    const weekRes = await WEEK_GET(
      new Request(
        `http://localhost/api/admin/calendar/appointments?from=${days[0]}&to=${days[6]}`,
      ),
    );
    const weekBody = (await weekRes.json()) as {
      appointments: ClientRow[];
    };
    assert(weekRes.status === 200, 'week 200');
    assert(
      weekBody.appointments.some((c) => c.name === 'Клієнт 50000'),
      'late client visible today',
    );
    assert(
      weekBody.appointments.some((c) => c.name === 'Сьогоднішній клієнт'),
      'today slot present',
    );
    assert(
      weekBody.appointments.some((c) => c.name === 'Завтрашній клієнт'),
      'tomorrow slot present',
    );
    assert(
      weekBody.appointments.filter((c) => c.nextAppointment === today).length > 1,
      'several slots same day',
    );
    assert(
      !weekBody.appointments.some((c) => c.name === 'Наступний тиждень'),
      'next week excluded from current week',
    );
    const nextDays = weekDates(nextWeek);
    const nextRes = await WEEK_GET(
      new Request(
        `http://localhost/api/admin/calendar/appointments?from=${nextDays[0]}&to=${nextDays[6]}`,
      ),
    );
    const nextBody = (await nextRes.json()) as { appointments: ClientRow[] };
    assert(
      nextBody.appointments.some((c) => c.name === 'Наступний тиждень'),
      'next week appointment loaded',
    );

    const list1 = await WEEK_GET(
      new Request('http://localhost/api/admin/calendar/appointments?list=1&limit=30'),
    );
    const listBody = (await list1.json()) as {
      appointments: ClientRow[];
      hasMore: boolean;
      nextCursor: string | null;
    };
    assert(listBody.appointments.length === 30, 'visits page size');
    assert(listBody.hasMore, 'more than 100 booked still paginates');

    const reminders = await loadReminders();
    assert(
      reminders.today.some((item) => item.name === 'Клієнт 50000' && item.time === '18:00'),
      'reminders include late client',
    );
    assert(
      reminders.tomorrow.some((item) => item.name === 'Завтрашній клієнт'),
      'reminders include tomorrow',
    );

    const feed = await FEED_GET(
      new NextRequest(
        'http://localhost/api/calendar/feed?token=vs052b-calendar-feed-token',
      ),
    );
    const ics = await feed.text();
    assert(feed.status === 200, 'feed 200');
    assert(ics.includes('Клієнт 50000'), 'ics keeps late client');
    assert(ics.includes('Наступний тиждень'), 'ics keeps next week');
  });

  await run('calendar change and cancel stay consistent', async () => {
    await col.deleteMany({});
    const today = localTodayStr();
    await insertClients(col, 1, 0, () => ({
      name: 'Змінний запис',
      nextAppointment: today,
      nextAppointmentTime: '10:00',
      nextAppointmentService: 'Пахви',
    }));
    const first = await readPage(GET, '?limit=30');
    const client = first.body.clients[0];
    const moved = addDaysToDateStr(today, 1);
    const patch = await PATCH(
      new Request('http://localhost/api/admin/clients', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: client._id,
          nextAppointment: moved,
          nextAppointmentTime: '15:00',
        }),
      }),
    );
    assert(patch.status === 200, 'appointment moved');
    const days = weekDates(today);
    const week = await WEEK_GET(
      new Request(
        `http://localhost/api/admin/calendar/appointments?from=${days[0]}&to=${days[6]}`,
      ),
    );
    const weekBody = (await week.json()) as { appointments: ClientRow[] };
    const slot = weekBody.appointments.find((c) => c._id === client._id);
    if (days.includes(moved)) {
      assert(slot?.nextAppointment === moved, 'moved slot in week');
      assert(slot?.nextAppointmentTime === '15:00', 'moved time');
    }
    const cancel = await PATCH(
      new Request('http://localhost/api/admin/clients', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: client._id,
          nextAppointment: '',
          nextAppointmentTime: '',
        }),
      }),
    );
    assert(cancel.status === 200, 'appointment cancelled');
    const after = await WEEK_GET(
      new Request(
        `http://localhost/api/admin/calendar/appointments?from=${days[0]}&to=${days[6]}`,
      ),
    );
    const afterBody = (await after.json()) as { appointments: ClientRow[] };
    assert(
      !afterBody.appointments.some((c) => c._id === client._id),
      'cancelled slot gone',
    );
  });

  await run('calendar week crosses month and year boundary', async () => {
    await col.deleteMany({});
    await insertClients(col, 2, 0, (i) => ({
      name: i === 0 ? 'Грудень' : 'Січень',
      nextAppointment: i === 0 ? '2026-12-31' : '2027-01-01',
      nextAppointmentTime: '10:00',
      nextAppointmentService: 'Пахви',
    }));
    const days = weekDates('2026-12-31');
    assert(days.includes('2026-12-31') && days.includes('2027-01-01'), 'week spans year');
    const week = await WEEK_GET(
      new Request(
        `http://localhost/api/admin/calendar/appointments?from=${days[0]}&to=${days[6]}`,
      ),
    );
    const body = (await week.json()) as { appointments: ClientRow[] };
    assert(body.appointments.some((c) => c.name === 'Грудень'), 'december kept');
    assert(body.appointments.some((c) => c.name === 'Січень'), 'january kept');
  });

  await run('formatted phone search ignores spaces brackets and hyphens', async () => {
    await col.deleteMany({});
    await insertClients(col, 3);
    await col.insertMany([
      clientDoc(90, {
        name: 'Формат телефону',
        phone: '+380 (67) 123-45-67',
        telegram: '',
        source: 'Сайт',
      }),
      clientDoc(91, {
        name: 'Telegram digits',
        phone: '+380509999991',
        telegram: '@380671234567',
        source: 'Сайт',
      }),
    ]);
    assert(isPhoneSearchQuery('380671234567'), 'digit query is phone');
    assert(!isPhoneSearchQuery('@380671234567'), 'telegram query is not phone');
    assert(
      !isPhoneSearchQuery('call 380671234567'),
      'arbitrary text is not phone',
    );
    const digits = await readPage(GET, `?q=${encodeURIComponent('380671234567')}`);
    assert(
      digits.body.clients.some((c) => c.phone === '+380 (67) 123-45-67'),
      'digit search finds formatted phone',
    );
    assert(
      !digits.body.clients.some((c) => c.telegram === '@380671234567'),
      'digit search does not mix telegram username',
    );
    const punctuated = await readPage(
      GET,
      `?q=${encodeURIComponent('+380 (67) 123-45-67')}`,
    );
    assert(
      punctuated.body.clients.some((c) => c.name === 'Формат телефону'),
      'punctuated search finds formatted phone',
    );
    const telegram = await readPage(
      GET,
      `?q=${encodeURIComponent('@380671234567')}`,
    );
    assert(
      telegram.body.clients.some((c) => c.telegram === '@380671234567'),
      'telegram search still works',
    );
    const text = await readPage(
      GET,
      `?q=${encodeURIComponent('call 380671234567')}`,
    );
    assert(
      !text.body.clients.some((c) => c.phone === '+380 (67) 123-45-67'),
      'does not extract phone from arbitrary text',
    );
    const byName = await readPage(GET, `?q=${encodeURIComponent('Формат')}`);
    assert(byName.body.clients.some((c) => c.name === 'Формат телефону'), 'name');
    const bySource = await readPage(GET, `?q=${encodeURIComponent('сайт')}`);
    assert(bySource.body.clients.some((c) => c.source === 'Сайт'), 'source');
  });

  await run('retry after Mongo recovery loads clients again', async () => {
    await col.deleteMany({});
    await insertClients(col, 2);
    await mongoose.disconnect();
    const recovered = await readPage(GET, '?limit=30');
    assert(recovered.status === 200, `recovered GET ${recovered.status}`);
    assert(recovered.body.clients.length === 2, 'clients return after recovery');
  });

  await run('unavailable Mongo returns 503 for clients and calendar', async () => {
    await mongoose.disconnect();
    await replset.stop();
    const clients = await readPage(GET, '?limit=30');
    assert(clients.status === 503, `clients 503, got ${clients.status}`);
    const week = await WEEK_GET(
      new Request(
        'http://localhost/api/admin/calendar/appointments?from=2026-12-01&to=2026-12-07',
      ),
    );
    assert(week.status === 503, `calendar 503, got ${week.status}`);
  });

  console.log(`${passed}/${passed} passed`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
