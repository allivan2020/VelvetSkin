/**
 * VS-05.3b — scalar $expr pagination, opaque cursors, array phase, explain.
 */
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

const BSON = mongoose.mongo.BSON;
const SECRET_MARK = 'VS053B_SECRET_CURSOR_LEAK';

type ExplainSummary = {
  stage: string;
  indexName?: string;
  examined: number;
  returned: number;
  ms: number;
};

function summarizeExplain(doc: {
  executionStats?: {
    executionTimeMillis?: number;
    totalDocsExamined?: number;
    nReturned?: number;
    executionStages?: { stage?: string; indexName?: string; inputStage?: unknown };
  };
}): ExplainSummary {
  const stats = doc.executionStats;
  let node = stats?.executionStages;
  let indexName: string | undefined;
  let stage = 'unknown';
  while (node && typeof node === 'object') {
    const n = node as { stage?: string; indexName?: string; inputStage?: unknown };
    if (n.indexName) indexName = n.indexName;
    if (n.stage && n.stage !== 'LIMIT') stage = n.stage;
    node = n.inputStage as typeof node;
  }
  return {
    stage,
    indexName,
    examined: stats?.totalDocsExamined ?? 0,
    returned: stats?.nReturned ?? 0,
    ms: stats?.executionTimeMillis ?? 0,
  };
}

async function walkApi(
  get: (q: string) => Promise<Response>,
  prefix: string,
  untilEnd = true,
  max?: number,
): Promise<{ ids: string[]; lastCursor: string | null }> {
  const ids: string[] = [];
  let cursor: string | null = null;
  for (let guard = 0; guard < 60_000; guard++) {
    const parts: string[] = [prefix, cursor ? `cursor=${encodeURIComponent(cursor)}` : ''].filter(Boolean);
    const res = await get(parts.join('&'));
    assert.equal(res.status, 200, parts.join('&'));
    const data = (await res.json()) as { _id: string }[];
    ids.push(...data.map((r) => r._id));
    cursor = res.headers.get('X-Next-Cursor');
    if (!cursor) break;
    if (!untilEnd && max != null && ids.length >= max) break;
  }
  return { ids, lastCursor: cursor };
}

async function main() {
  const rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const explainOut: Record<string, ExplainSummary> = {};

  try {
    process.env.MONGODB_URI = rs.getUri('vs053b');
    const { expectedReviewWalkIds } = await import('../src/lib/review-query');
    const { reviewFilter } = await import('../src/lib/review-legacy-filter');
    const { readReviewPage, scalarStreamFilter } = await import('../src/lib/reviews');
    const connectToDatabase = (await import('../src/lib/mongodb')).default;
    const { GET: publicGet } = await import('../src/app/api/reviews/route');
    const { GET: adminGet } = await import('../src/app/api/admin/reviews/route');
    await connectToDatabase();
    const col = mongoose.connection.collection('reviews');
    const get = (admin: boolean, query = '') =>
      (admin ? adminGet : publicGet)(new Request(`http://localhost/api/reviews?${query}`));

    await run('12 Date + 5 numeric full walk', async () => {
      await col.deleteMany({});
      for (let i = 0; i < 12; i++) {
        await col.insertOne({
          name: `Date ${i}`,
          text: 'x',
          isApproved: true,
          createdAt: new Date(2024, 0, i + 1),
        });
      }
      for (let i = 0; i < 5; i++) {
        await col.insertOne({
          name: `Num ${i}`,
          text: 'x',
          isApproved: true,
          createdAt: 1000 + i,
        });
      }
      const expected = await expectedReviewWalkIds(col, { isApproved: true }, false);
      const walked = await walkApi((q) => get(false, q), '', true);
      assert.deepEqual(walked.ids, expected);
    });

    await run('mixed types limits 1 2 3 10 public admin reverse', async () => {
      await col.deleteMany({});
      const oid = () => new mongoose.Types.ObjectId();
      const docs: Record<string, unknown>[] = [
        { tag: 'regex-a', isApproved: true, text: 'x', createdAt: /a/i },
        { tag: 'regex-b', isApproved: true, text: 'x', createdAt: /b/i },
        { tag: 'ts', isApproved: true, text: 'x', createdAt: new BSON.Timestamp({ t: 2, i: 1 }) },
        { tag: 'date-a', isApproved: true, text: 'x', createdAt: new Date('2020-06-01') },
        { tag: 'date-b', isApproved: true, text: 'x', createdAt: new Date('2020-06-01') },
        { tag: 'bool', isApproved: true, text: 'x', createdAt: true },
        { tag: 'oid', isApproved: true, text: 'x', createdAt: oid() },
        { tag: 'bin', isApproved: true, text: 'x', createdAt: new BSON.Binary(Buffer.from('ab')) },
        { tag: 'obj', isApproved: true, text: 'x', createdAt: { k: 1, [SECRET_MARK]: true } },
        { tag: 'str', isApproved: true, text: 'x', createdAt: 'legacy' },
        { tag: 'num-a', isApproved: true, text: 'x', createdAt: 42 },
        { tag: 'num-b', isApproved: true, text: 'x', createdAt: 7 },
        { tag: 'long', isApproved: true, text: 'x', createdAt: BSON.Long.fromString('9007199254740993') },
        { tag: 'dec', isApproved: true, text: 'x', createdAt: BSON.Decimal128.fromString('9.5') },
        { tag: 'nan', isApproved: true, text: 'x', createdAt: new Date(NaN) },
        { tag: 'null-a', isApproved: true, text: 'x', createdAt: null },
        { tag: 'null-b', isApproved: true, text: 'x' },
        { tag: 'arr-empty', isApproved: true, text: 'x', createdAt: [] },
        { tag: 'arr-mix', isApproved: true, text: 'x', createdAt: [1, null, new Date(0)] },
        { tag: 'hidden', isApproved: false, text: 'x', createdAt: new Date() },
      ];
      await col.insertMany(docs);
      for (const admin of [false, true]) {
        for (const reverse of admin ? [false] : [false, true]) {
          const prefix = reverse ? 'reverse=1' : '';
          const filter = admin ? {} : { isApproved: true };
          const expected = await expectedReviewWalkIds(col, filter, reverse);
          for (const limit of [1, 2, 3, 10]) {
            let cursor: string | null = null;
            const ids: string[] = [];
            for (;;) {
              const q = [
                prefix,
                `limit=${limit}`,
                cursor ? `cursor=${encodeURIComponent(cursor)}` : '',
              ]
                .filter(Boolean)
                .join('&');
              const res = await get(admin, q);
              assert.equal(res.status, 200);
              const chunk = (await res.json()) as { _id: string }[];
              ids.push(...chunk.map((r) => r._id));
              cursor = res.headers.get('X-Next-Cursor');
              if (!cursor) break;
            }
            assert.deepEqual(ids, expected, `${admin ? 'crm' : 'pub'} rev=${reverse} lim=${limit}`);
            assert.equal(new Set(ids).size, ids.length);
          }
        }
      }
      const page1 = await get(false, 'limit=1');
      const cursorHdr = page1.headers.get('X-Next-Cursor');
      assert.ok(cursorHdr);
      const decoded = Buffer.from(
        cursorHdr.startsWith('o.') ? cursorHdr.slice(2) : cursorHdr,
        cursorHdr.startsWith('o.') ? 'base64url' : 'base64url',
      ).toString('utf8');
      assert.ok(!decoded.includes(SECRET_MARK));
    });

    await run('invalid and tampered cursors', async () => {
      for (const q of ['cursor=!', 'cursor=', 'limit=0', 'reverse=2']) {
        assert.equal((await get(false, q)).status, 400);
      }
      const badOpaque = 'o.' + Buffer.from('tamper').toString('base64url');
      assert.equal((await get(false, `cursor=${badOpaque}`)).status, 400);
      const legacy = Buffer.from(
        JSON.stringify([false, false, 'date', 'not-iso', '0'.repeat(24)]),
      ).toString('base64url');
      assert.equal((await get(false, `cursor=${legacy}`)).status, 400);
    });

    await run('single-query ordinary public first page', async () => {
      await col.deleteMany({});
      for (let i = 0; i < 20; i++) {
        await col.insertOne({
          name: `D${i}`,
          text: 'x',
          isApproved: true,
          createdAt: new Date(2024, 5, i + 1),
        });
      }
      let finds = 0;
      const prevDbg = mongoose.get('debug');
      mongoose.set('debug', (_coll: string, method: string) => {
        if (method === 'find') finds += 1;
      });
      try {
        const page = await readReviewPage({ admin: false, limit: 10, reverse: false });
        assert.equal(page.rows.length, 10);
        assert.equal(finds, 1, `expected 1 find, got ${finds}`);
      } finally {
        mongoose.set('debug', prevDbg);
      }
    });

    await run('explain on 50k Date reviews (actual app filters)', async () => {
      await col.deleteMany({});
      await col.dropIndexes();
      const bulk = Array.from({ length: 50_000 }, (_, i) => ({
        name: `E${i}`,
        text: 'x',
        isApproved: i % 5 !== 0,
        createdAt: new Date(2020, 0, 1 + (i % 400)),
      }));
      for (let i = 0; i < bulk.length; i += 2000) {
        await col.insertMany(bulk.slice(i, i + 2000));
      }
      const pubBase = { isApproved: true };
      const legacyQ = reviewFilter(false);
      const newQ = scalarStreamFilter(pubBase, null, false);
      const deepRow = await col
        .find(pubBase)
        .sort({ createdAt: -1, _id: -1 })
        .skip(25_000)
        .limit(1)
        .next();
      assert.ok(deepRow);
      const deepLegacy = reviewFilter(
        false,
        { createdAt: deepRow.createdAt as Date, _id: deepRow._id },
        false,
      );
      const deepNew = scalarStreamFilter(
        pubBase,
        {
          kind: 'legacy',
          legacyKind: 'date',
          createdAt: deepRow.createdAt as Date,
          _id: deepRow._id,
        },
        false,
      );

      explainOut.legacyFirstBefore = summarizeExplain(
        await col.find(legacyQ).sort({ createdAt: -1, _id: -1 }).limit(11).explain('executionStats'),
      );
      explainOut.scalarFirstBefore = summarizeExplain(
        await col.find(newQ).sort({ createdAt: -1, _id: -1 }).limit(11).explain('executionStats'),
      );
      explainOut.legacyDeepBefore = summarizeExplain(
        await col.find(deepLegacy).sort({ createdAt: -1, _id: -1 }).limit(11).explain('executionStats'),
      );
      explainOut.scalarDeepBefore = summarizeExplain(
        await col.find(deepNew).sort({ createdAt: -1, _id: -1 }).limit(11).explain('executionStats'),
      );

      await col.createIndexes([
        { key: { createdAt: -1, _id: -1 }, name: 'createdAt_-1__id_-1' },
        {
          key: { isApproved: 1, createdAt: -1, _id: -1 },
          name: 'isApproved_1_createdAt_-1__id_-1',
        },
      ]);

      explainOut.legacyFirstAfter = summarizeExplain(
        await col.find(legacyQ).sort({ createdAt: -1, _id: -1 }).limit(11).explain('executionStats'),
      );
      explainOut.scalarFirstAfter = summarizeExplain(
        await col.find(newQ).sort({ createdAt: -1, _id: -1 }).limit(11).explain('executionStats'),
      );
      explainOut.scalarDeepAfter = summarizeExplain(
        await col.find(deepNew).sort({ createdAt: -1, _id: -1 }).limit(11).explain('executionStats'),
      );

      assert.ok(explainOut.scalarFirstAfter.examined <= 50, 'indexed first page should examine few docs');
      assert.ok(explainOut.scalarDeepAfter.examined <= 50, 'indexed deep page should examine few docs');
    });

    await run('50k walks until cursor null (public, reverse, CRM)', async () => {
      const pubExpected = await expectedReviewWalkIds(col, { isApproved: true }, false);
      const pub = await walkApi((q) => get(false, q), '', true);
      assert.equal(pub.ids.length, pubExpected.length);
      assert.equal(pub.lastCursor, null);
      const rev = await walkApi((q) => get(false, q), 'reverse=1', true);
      const revExp = await expectedReviewWalkIds(col, { isApproved: true }, true);
      assert.deepEqual(rev.ids, revExp);
      const crm = await walkApi((q) => get(true, q), 'limit=100', true);
      const crmExp = await expectedReviewWalkIds(col, {}, false);
      assert.deepEqual(crm.ids, crmExp);
    });

    console.log('EXPLAIN_TABLE', JSON.stringify(explainOut, null, 2));
    console.log('PASS vs053b');
  } finally {
    await mongoose.disconnect();
    await rs.stop();
  }
}

async function run(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log('PASS', name);
  } catch (e) {
    console.error('FAIL', name, e);
    throw e;
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});