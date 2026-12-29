/**
 * VS-05.3b regressions: review pagination over every createdAt BSON type.
 */
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  arrayPhaseFilter,
  expectedReviewWalkIds,
  explainQuery,
  reverseScanPipeline,
  reviewFilter,
  scalarStreamFilter,
} from './review-test-helpers';

const BSON = mongoose.mongo.BSON;
const SECRET = 'VS053B_SECRET_MARKER';
const PUBLIC = { name: 'public', admin: false, reverse: false };
const REVERSE = { name: 'reverse', admin: false, reverse: true };
const CRM = { name: 'crm', admin: true, reverse: false };
const MODES = [PUBLIC, REVERSE, CRM];
type Mode = typeof PUBLIC;
const INDEXES: mongoose.mongo.IndexDescription[] = [
  { key: { createdAt: -1 as const, _id: -1 as const } },
  { key: { isApproved: 1 as const, createdAt: -1 as const, _id: -1 as const } },
];

const review = (createdAt: unknown, isApproved = true): Record<string, unknown> => ({
  name: 'Reviewer',
  text: 'text',
  isApproved,
  idempotencyKey: 'private',
  ...(createdAt === undefined ? {} : { createdAt }),
});
const scope = (mode: Mode) => (mode.admin ? {} : { isApproved: true });

async function run(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log('PASS', name);
  } catch (e) {
    console.error('FAIL', name);
    throw e;
  }
}

async function main() {
  const rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  try {
    process.env.MONGODB_URI = rs.getUri('vs053b');
    const { readReviewPage } = await import('../src/lib/reviews');
    const { decodeReviewCursor } = await import('../src/lib/review-cursor');
    const { normalizeAcceptedDateString, reviewDisplayDates } = await import('../src/lib/review-date');
    const { GET: publicGet } = await import('../src/app/api/reviews/route');
    const { GET: adminGet } = await import('../src/app/api/admin/reviews/route');
    await (await import('../src/lib/mongodb')).default();
    const col = mongoose.connection.collection('reviews');

    const get = (mode: Mode, limit: number, cursor?: string | null) => {
      const params = new URLSearchParams({ limit: String(limit) });
      if (mode.reverse) params.set('reverse', '1');
      if (cursor) params.set('cursor', cursor);
      return (mode.admin ? adminGet : publicGet)(new Request(`http://localhost/api/reviews?${params}`));
    };

    const walk = async (mode: Mode, limit: number, maxPages = 10_000) => {
      const ids: string[] = [];
      const cursors: string[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < maxPages; page++) {
        const res = await get(mode, limit, cursor);
        const body = await res.text();
        assert.equal(res.status, 200, `${mode.name} page ${page}: ${body}`);
        assert.ok(!body.includes(SECRET) && !body.includes('idempotencyKey'), 'internal data leaked');
        const rows = JSON.parse(body) as { _id: string; createdAt: unknown; formattedDate?: string }[];
        assert.ok(rows.length <= limit);
        for (const row of rows) {
          if (mode.admin) {
            assert.ok(row.createdAt === null || typeof row.createdAt === 'string');
          } else {
            assert.deepEqual(Object.keys(row).sort(), ['_id', 'createdAt', 'formattedDate', 'name', 'text']);
            assert.equal(typeof row.createdAt, 'string');
            assert.match(String(row.formattedDate), /^(\d{2}\.\d{2}\.\d{4})?$/);
          }
          ids.push(row._id);
        }
        cursor = res.headers.get('X-Next-Cursor');
        if (!cursor) return { ids, cursors };
        const decoded = Buffer.from(cursor.replace(/^o\./, ''), 'base64url').toString('latin1');
        assert.ok(!decoded.includes(SECRET), 'cursor exposes createdAt');
        cursors.push(cursor);
      }
      throw new Error(`${mode.name}: walk did not finish`);
    };

    const expectFullWalk = async (mode: Mode, limit: number) => {
      const expected = await expectedReviewWalkIds(col, scope(mode), mode.reverse);
      const result = await walk(mode, limit, Math.ceil(expected.length / limit) + 2);
      assert.equal(result.ids.length, expected.length);
      assert.equal(new Set(result.ids).size, expected.length);
      assert.deepEqual(result.ids, expected, `${mode.name} limit=${limit}`);
      return result;
    };

    await run('original case: 12 Date + 5 numeric', async () => {
      await col.insertMany([
        ...Array.from({ length: 12 }, (_, i) => review(new Date(Date.UTC(2024, 0, i + 1)))),
        ...Array.from({ length: 5 }, (_, i) => review(1_700_000_000_000 + i)),
      ]);
      for (const mode of MODES) {
        for (const limit of [1, 3, 10]) {
          assert.equal((await expectFullWalk(mode, limit)).ids.length, 17);
        }
      }
    });

    await run('only real dates are displayed', async () => {
      for (const ok of ['2024-01-01', '2024-02-29T10:20', '2024-01-01T10:20:30.123Z', '2024-01-01T10:20:30+02:00']) {
        assert.equal(normalizeAcceptedDateString(ok), ok);
      }
      for (const bad of ['1', 'foo 2', 'legacy', '2024-02-31', '2023-02-29', '']) {
        assert.equal(normalizeAcceptedDateString(bad), null);
      }
      for (const hidden of [5, true, { a: 1 }, [1], null, undefined]) {
        assert.deepEqual(reviewDisplayDates(hidden), { createdAt: '', formattedDate: '' });
      }
    });

    await run('mixed types, ties and page boundaries, with and without indexes', async () => {
      const oid = new mongoose.Types.ObjectId();
      const values: unknown[] = [
        new BSON.MinKey(), null, undefined,
        NaN, -Infinity, Infinity, 0, -0, 1.5, 5, new BSON.Double(5), BSON.Long.fromNumber(5),
        BSON.Decimal128.fromString('5'),
        BSON.Long.fromString('9007199254740992'), BSON.Long.fromString('9007199254740993'),
        '', 'legacy', '$x', '2024-01-01', 'y'.repeat(2000), 'z'.repeat(5000),
        {}, { a: 1 }, { a: new BSON.Double(1) }, { $gt: 1 }, { [SECRET]: 1 }, { big: SECRET.repeat(300) },
        new BSON.Binary(Buffer.from('ab')), new BSON.Binary(Buffer.alloc(16), 4),
        oid, new mongoose.Types.ObjectId(), true, false,
        new Date(0), new Date('2025-05-05'),
        new BSON.Timestamp({ t: 1, i: 1 }), new BSON.Timestamp({ t: 9, i: 1 }),
        new BSON.BSONRegExp('a', 'x'), new BSON.BSONRegExp('', ''),
        new BSON.Code('x'), new BSON.Code('x', { a: 1 }), new BSON.DBRef('c', oid), new BSON.MaxKey(),
        [], [1, 2], [new Date(5), null], [[1]], [{ [SECRET]: 1 }],
      ];
      await col.deleteMany({});
      await col.insertMany([
        ...values.map((v) => review(v)),
        ...values.map((v) => review(v)),
        ...values.map((v) => review(v, false)),
      ]);
      for (const indexed of [false, true]) {
        if (indexed) await col.createIndexes(INDEXES);
        for (const mode of MODES) {
          for (const limit of [1, 2, 3, 10]) {
            const { cursors } = await expectFullWalk(mode, limit);
            if (limit === 1) {
              const kinds = new Set(cursors.map((c) => decodeReviewCursor(c, mode.admin, mode.reverse)?.kind));
              for (const kind of ['legacy', 'opaque', 'anchor', 'array'] as const) assert.ok(kinds.has(kind), kind);
            }
          }
        }
      }
    });

    await run('reverse walk mirrors forward walk when createdAt holds arrays', async () => {
      await col.dropIndexes();
      const day = (i: number) => new Date(Date.UTC(2025, 0, i + 1));
      const arrayValues: unknown[] = [[], [day(3)], [day(1), day(9)], [1, 'a'], [[day(2)]], [{ [SECRET]: 1 }]];
      const shapes = [
        { scalars: 14, arrays: 1 },
        { scalars: 14, arrays: 3 },
        { scalars: 12, arrays: 12 },
        { scalars: 0, arrays: 5 },
      ];
      for (const indexed of [false, true]) {
        if (indexed) await col.createIndexes(INDEXES);
        for (const { scalars, arrays } of shapes) {
          await col.deleteMany({});
          const withId = (doc: Record<string, unknown>) => ({ _id: new mongoose.Types.ObjectId(), ...doc });
          const scalarDocs = Array.from({ length: scalars }, (_, i) => withId(review(day(i))));
          const arrayDocs = Array.from({ length: arrays }, (_, i) => withId(review(arrayValues[i % arrayValues.length])));
          await col.insertMany([...scalarDocs, ...arrayDocs, review([day(0)], false), review(day(20), false)]);
          const expected = [...scalarDocs.reverse(), ...arrayDocs.reverse()].map((d) => String(d._id));
          for (const limit of [1, 2, 3, 10]) {
            const forward = (await walk(PUBLIC, limit)).ids;
            const reverse = (await walk(REVERSE, limit)).ids;
            assert.deepEqual(forward, expected, `forward ${scalars}+${arrays} limit=${limit}`);
            assert.deepEqual(reverse, [...forward].reverse(), `reverse ${scalars}+${arrays} limit=${limit}`);
          }
          // The carousel opens with one reverse row, then continues in pages of ten.
          const first = await get(REVERSE, 1);
          const seen = ((await first.json()) as { _id: string }[]).map((r) => r._id);
          let cursor = first.headers.get('X-Next-Cursor');
          assert.equal(decodeReviewCursor(cursor!, false, true)?.kind, 'array');
          while (cursor) {
            const res = await get(REVERSE, 10, cursor);
            seen.push(...((await res.json()) as { _id: string }[]).map((r) => r._id));
            cursor = res.headers.get('X-Next-Cursor');
          }
          assert.deepEqual(seen, [...expected].reverse());
        }
      }
      await col.dropIndexes();
    });

    await run('opaque cursor: tampering, scope, deleted anchor', async () => {
      await col.deleteMany({});
      await col.insertMany([review({ [SECRET]: 1 }), review({ [SECRET]: 1 }), review(3), review(2)]);
      const { ids, cursors } = await expectFullWalk(PUBLIC, 1);
      const cursor = cursors[0];
      assert.equal(decodeReviewCursor(cursor, false, false)?.kind, 'opaque');
      assert.equal((await get(CRM, 1, cursor)).status, 400);
      assert.equal((await get(REVERSE, 1, cursor)).status, 400);
      const bytes = Buffer.from(cursor.slice(2), 'base64url');
      bytes[bytes.length - 1] ^= 0xff;
      assert.equal((await get(PUBLIC, 1, `o.${bytes.toString('base64url')}`)).status, 400);
      assert.equal((await get(PUBLIC, 1, 'o.AAAA')).status, 400);

      await col.deleteOne({ _id: new mongoose.Types.ObjectId(ids[0]) });
      const next = (await (await get(PUBLIC, 10, cursor)).json()) as { _id: string }[];
      assert.deepEqual(next.map((r) => r._id), ids.slice(1));

      await col.deleteMany({});
      await col.insertMany([review({ big: SECRET.repeat(300) }), review(1)]);
      const anchored = await expectFullWalk(PUBLIC, 1);
      assert.equal(decodeReviewCursor(anchored.cursors[0], false, false)?.kind, 'anchor');
      await col.deleteOne({ _id: new mongoose.Types.ObjectId(anchored.ids[0]) });
      assert.equal((await get(PUBLIC, 1, anchored.cursors[0])).status, 400);
    });

    await run('ordinary page issues one query', async () => {
      await col.deleteMany({});
      await col.insertMany(Array.from({ length: 15 }, (_, i) => review(new Date(Date.UTC(2024, 3, i + 1)))));
      let finds = 0;
      mongoose.set('debug', (_c: string, method: string) => {
        if (method === 'find') finds += 1;
      });
      try {
        await readReviewPage({ admin: false, limit: 10, reverse: false });
      } finally {
        mongoose.set('debug', false);
      }
      assert.equal(finds, 1);
    });

    const profiled = async (fn: () => Promise<unknown>) => {
      const db = mongoose.connection.db!;
      await db.command({ profile: 0 });
      await db.collection('system.profile').drop().catch(() => undefined);
      await db.command({ profile: 2 });
      try {
        await fn();
      } finally {
        await db.command({ profile: 0 });
      }
      const ops = await db.collection('system.profile').find({ ns: `${db.databaseName}.reviews` }).toArray();
      return ops.filter((op) => op.command?.find || op.command?.aggregate);
    };

    await run('reverse reads: one scan without index, one query after a scalar cursor', async () => {
      const ops = await profiled(() => readReviewPage({ admin: false, limit: 1, reverse: true }));
      assert.equal(ops.length, 1);
      assert.ok(ops[0].command.aggregate);
      const { nextCursor } = await readReviewPage({ admin: false, limit: 1, reverse: true });
      const cursor = decodeReviewCursor(nextCursor!, false, true)!;
      const next = await profiled(() => readReviewPage({ admin: false, limit: 10, reverse: true, cursor }));
      assert.equal(next.length, 1);
      assert.ok(next[0].command.find);
    });

    await run('explain on 50,000 Date reviews', async () => {
      await col.deleteMany({});
      for (let i = 0; i < 50_000; i += 5000) {
        await col.insertMany(Array.from({ length: 5000 }, (_, k) => ({
          name: 'Reviewer', text: 'text', isApproved: (i + k) % 5 !== 0,
          createdAt: new Date(1_600_000_000_000 + Math.floor((i + k) / 3) * 60_000),
        })));
      }
      const deep = await col.find({ isApproved: true }).sort({ createdAt: -1, _id: -1 }).skip(25_000).limit(1).next();
      assert.ok(deep);
      const key = { _id: deep._id as mongoose.Types.ObjectId, createdAt: deep.createdAt as Date };
      for (const indexed of [false, true]) {
        if (indexed) await col.createIndexes(INDEXES);
        for (const mode of MODES) {
          const order = mode.reverse ? 1 : -1;
          const sort = { createdAt: order, _id: order } as const;
          const limit = mode.admin ? 31 : 11;
          const queries = {
            'first main': reviewFilter(mode.admin, undefined, mode.reverse),
            'first new': scalarStreamFilter(scope(mode), null, mode.reverse),
            'deep main': reviewFilter(mode.admin, key, mode.reverse),
            'deep new': scalarStreamFilter(scope(mode), { kind: 'legacy', legacyKind: 'date', ...key }, mode.reverse),
          };
          const singlePass = mode.reverse && !indexed;
          for (const [label, filter] of Object.entries(queries)) {
            if (singlePass && label === 'first new') continue;
            const ex = await explainQuery(col, filter, sort, limit);
            console.log(`EXPLAIN ${mode.name} ${label} indexed=${indexed}`, JSON.stringify(ex));
            assert.equal(ex.returned, limit);
            if (indexed && label.endsWith('new')) {
              assert.match(ex.plan, /IXSCAN/);
              assert.ok(ex.keys <= limit * 2 && ex.docs <= limit * 4, JSON.stringify(ex));
            }
          }
          if (singlePass) continue;
          const arrays = await explainQuery(col, arrayPhaseFilter(scope(mode), null, mode.reverse), { _id: order }, limit);
          console.log(`EXPLAIN ${mode.name} arrays indexed=${indexed}`, JSON.stringify(arrays));
          if (indexed) assert.ok(arrays.docs === 0 && arrays.keys <= 2, JSON.stringify(arrays));
        }
        if (!indexed) {
          const ex = await col.aggregate(reverseScanPipeline({ isApproved: true }, null, 11, { createdAt: 1 })).explain('executionStats');
          const stats = ex.executionStats ?? ex.stages?.[0]?.$cursor?.executionStats;
          console.log('EXPLAIN reverse first single-pass indexed=false', JSON.stringify({ docs: stats?.totalDocsExamined }));
          assert.equal(stats?.totalDocsExamined, 50_000);
        }
        const ops = await profiled(() => readReviewPage({ admin: false, limit: 1, reverse: true }));
        const docs = ops.reduce((sum, op) => sum + Number(op.docsExamined ?? 0), 0);
        console.log(`PROFILE reverse first indexed=${indexed} ops=${ops.length} docs=${docs}`);
        if (indexed) {
          assert.equal(ops.length, 2);
          assert.ok(docs > 0 && docs <= 8, `reverse first page examined ${docs} docs`);
        } else {
          assert.equal(ops.length, 1);
          assert.equal(docs, 50_000);
        }
      }
    });

    await run('full 50,000 walk through the API with indexes', async () => {
      await col.insertMany([
        review(99), review(99), review(true), review({ [SECRET]: 1 }),
        review('2024-01-01'), review(null), review(undefined), review(7, false),
      ]);
      for (const mode of MODES) {
        const { ids } = await expectFullWalk(mode, mode.admin ? 100 : 10);
        assert.equal(ids.length, mode.admin ? 50_008 : 40_007);
      }
    });

    console.log('PASS vs053b');
  } finally {
    await mongoose.disconnect();
    await rs.stop();
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
