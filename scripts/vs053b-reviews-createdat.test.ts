/**
 * VS-05.3b regressions: mixed createdAt BSON types, cursor walk, index explain.
 */
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { BSON } from 'mongodb';
const PUBLIC_KEYS = ['_id', 'createdAt', 'formattedDate', 'name', 'text'];

async function walk(
  get: (q: string) => Promise<Response>,
  prefix = '',
  max?: number,
): Promise<{ ids: string[]; cursor: string | null }> {
  let cursor: string | null = null;
  const ids: string[] = [];
  for (let guard = 0; guard < 20_000; guard++) {
    const parts = [prefix, cursor ? `cursor=${encodeURIComponent(cursor)}` : ''].filter(Boolean);
    const q = parts.join('&');
    const res = await get(q);
    assert.equal(res.status, 200);
    const data = (await res.json()) as { _id: string }[];
    assert.ok(Array.isArray(data));
    ids.push(...data.map((r) => r._id));
    cursor = res.headers.get('X-Next-Cursor');
    if (!cursor) break;
    if (max != null && ids.length >= max) break;
  }
  return { ids, cursor };
}

async function nativeIds(
  col: mongoose.mongo.Collection,
  filter: Record<string, unknown>,
  reverse: boolean,
) {
  const order = reverse ? 1 : -1;
  return (await col.find(filter).sort({ createdAt: order, _id: order }).toArray()).map((d) =>
    String(d._id),
  );
}

type ExplainNode = {
  stage?: string;
  indexName?: string;
  inputStage?: ExplainNode;
};

function explainLine(stats: {
  executionStats?: {
    nReturned?: number;
    totalDocsExamined?: number;
    executionStages?: ExplainNode;
  };
}) {
  let node = stats.executionStats?.executionStages;
  let indexName: string | undefined;
  while (node) {
    if (node.indexName) indexName = node.indexName;
    if (node.stage && node.stage !== 'LIMIT' && node.stage !== 'SORT') break;
    node = node.inputStage;
  }
  return {
    stage: node?.stage ?? 'unknown',
    indexName,
    returned: stats.executionStats?.nReturned,
    examined: stats.executionStats?.totalDocsExamined,
  };
}

async function main() {
  const rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const explain: Record<string, unknown> = {};

  try {
    process.env.MONGODB_URI = rs.getUri('vs053b');
    const { GET: publicGet } = await import('../src/app/api/reviews/route');
    const { GET: adminGet } = await import('../src/app/api/admin/reviews/route');
    const connectToDatabase = (await import('../src/lib/mongodb')).default;
    await connectToDatabase();
    const col = mongoose.connection.collection('reviews');
    const get = (admin: boolean, query = '') =>
      (admin ? adminGet : publicGet)(new Request(`http://localhost/api/reviews?${query}`));

    await run('original 12 Date + 5 numeric — full walk', async () => {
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
      const expected = await nativeIds(col, { isApproved: true }, false);
      assert.equal(expected.length, 17);
      const walked = await walk((q) => get(false, q));
      assert.equal(walked.ids.length, 17);
      assert.deepEqual(walked.ids, expected);
      assert.equal(new Set(walked.ids).size, 17);
    });

    await run('mixed BSON phases forward and reverse', async () => {
      await col.deleteMany({});
      const oid = () => new mongoose.Types.ObjectId();
      const docs: Record<string, unknown>[] = [
        { name: 'regex', isApproved: true, text: 'x', createdAt: /a/i },
        { name: 'timestamp', isApproved: true, text: 'x', createdAt: new BSON.Timestamp({ t: 2, i: 1 }) },
        { name: 'date', isApproved: true, text: 'x', createdAt: new Date('2020-06-01') },
        { name: 'bool', isApproved: true, text: 'x', createdAt: true },
        { name: 'objectId', isApproved: true, text: 'x', createdAt: oid() },
        { name: 'bin', isApproved: true, text: 'x', createdAt: new BSON.Binary(Buffer.from('x')) },
        { name: 'object', isApproved: true, text: 'x', createdAt: { k: 1 } },
        { name: 'string', isApproved: true, text: 'x', createdAt: 'legacy' },
        { name: 'number', isApproved: true, text: 'x', createdAt: 42 },
        { name: 'long', isApproved: true, text: 'x', createdAt: new BSON.Long(7) },
        { name: 'decimal', isApproved: true, text: 'x', createdAt: BSON.Decimal128.fromString('9.5') },
        { name: 'array', isApproved: true, text: 'x', createdAt: [1, 2] },
        { name: 'nullish-null', isApproved: true, text: 'x', createdAt: null },
        { name: 'nullish-miss', isApproved: true, text: 'x' },
      ];
      await col.insertMany(docs);
      const expected = await nativeIds(col, { isApproved: true }, false);
      const walked = await walk((q) => get(true, q), '', expected.length);
      assert.deepEqual(walked.ids, expected);
      const revExpected = await nativeIds(col, { isApproved: true }, true);
      const revWalked = await walk((q) => get(false, q), 'reverse=1', revExpected.length);
      assert.deepEqual(revWalked.ids, revExpected);
    });

    await run('page boundaries and identical createdAt', async () => {
      await col.deleteMany({});
      const shared = new Date('2025-01-15T12:00:00.000Z');
      await col.insertMany(
        Array.from({ length: 25 }, (_, i) => ({
          name: `T${i}`,
          text: 'x',
          isApproved: true,
          createdAt: i < 3 ? shared : i % 2 === 0 ? i : `${2000 + i}`,
        })),
      );
      const expected = await nativeIds(col, { isApproved: true }, false);
      for (const limit of [1, 2, 3, 10]) {
        let cursor: string | null = null;
        const ids: string[] = [];
        for (;;) {
          const res = await get(false, `limit=${limit}${cursor ? `&cursor=${cursor}` : ''}`);
          assert.equal(res.status, 200);
          const chunk = (await res.json()) as { _id: string }[];
          ids.push(...chunk.map((r) => r._id));
          cursor = res.headers.get('X-Next-Cursor');
          if (!cursor) break;
        }
        assert.deepEqual(ids, expected);
        assert.equal(new Set(ids).size, expected.length);
      }
    });

    await run('public projection and no internal leakage', async () => {
      await col.deleteMany({});
      await col.insertMany([
        { name: 'A', text: 't', isApproved: true, idempotencyKey: 'secret', createdAt: { bad: 1 } },
        { name: 'B', text: 't', isApproved: true, idempotencyKey: 'secret', createdAt: '2024-03-01' },
      ]);
      const res = await get(false, 'limit=10');
      const data = (await res.json()) as Record<string, unknown>[];
      for (const row of data) {
        assert.deepEqual(Object.keys(row).sort(), [...PUBLIC_KEYS].sort());
        assert.ok(!('idempotencyKey' in row));
        assert.ok(typeof row.createdAt === 'string');
        assert.ok(typeof row.formattedDate === 'string');
        if (row.name === 'A') {
          assert.equal(row.createdAt, '');
          assert.equal(row.formattedDate, '');
        }
      }
    });

    await run('50k walk with candidate indexes', async () => {
      await col.deleteMany({});
      await col.createIndexes([
        { key: { createdAt: -1, _id: -1 }, name: 'createdAt_-1__id_-1' },
        { key: { isApproved: 1, createdAt: -1, _id: -1 }, name: 'isApproved_1_createdAt_-1__id_-1' },
      ]);
      for (let i = 0; i < 50_000; i += 1000) {
        await col.insertMany(
          Array.from({ length: Math.min(1000, 50_000 - i) }, (_, k) => {
            const n = i + k;
            return {
              name: `Test ${n}`,
              text: 'x',
              isApproved: n % 5 !== 0,
              idempotencyKey: 'private',
              ...(n % 9 === 0
                ? {}
                : {
                    createdAt:
                      n % 9 === 1
                        ? null
                        : n % 9 === 2
                          ? 'legacy'
                          : n % 9 === 3
                            ? 42
                            : n % 9 === 4
                              ? true
                              : n % 9 === 5
                                ? { x: 1 }
                                : new Date(0),
                  }),
            };
          }),
        );
      }
      const crmExpected = await nativeIds(col, {}, false);
      assert.equal(crmExpected.length, 50_000);
      const crmWalk = await walk((q) => get(true, `limit=100&${q}`), '', 50_000);
      assert.deepEqual(crmWalk.ids, crmExpected);
      const pubExpected = await nativeIds(col, { isApproved: true }, false);
      const pubWalk = await walk((q) => get(false, q), '', pubExpected.length);
      assert.deepEqual(pubWalk.ids, pubExpected);
    });

    await col.deleteMany({});
    await col.insertMany(
      Array.from({ length: 5000 }, (_, n) => ({
        name: `E${n}`,
        text: 'x',
        isApproved: true,
        createdAt: new Date(2020, 0, 1 + (n % 50)),
      })),
    );

    const publicBase = { isApproved: true, createdAt: { $type: 'date' } };
    explain.beforeNormal = explainLine(
      await col.find(publicBase).sort({ createdAt: -1, _id: -1 }).limit(11).explain('executionStats'),
    );
    const deepRow = await col.find(publicBase).sort({ createdAt: -1, _id: -1 }).skip(2500).limit(1).next();
    assert.ok(deepRow);
    const deepFilter = {
      isApproved: true,
      $and: [
        { createdAt: { $type: 'date' } },
        {
          $or: [
            { createdAt: { $lt: deepRow.createdAt } },
            { createdAt: deepRow.createdAt, _id: { $lt: deepRow._id } },
          ],
        },
      ],
    };
    explain.beforeDeep = explainLine(
      await col.find(deepFilter).sort({ createdAt: -1, _id: -1 }).limit(11).explain('executionStats'),
    );

    await col.createIndexes([
      { key: { createdAt: -1, _id: -1 }, name: 'createdAt_-1__id_-1' },
      { key: { isApproved: 1, createdAt: -1, _id: -1 }, name: 'isApproved_1_createdAt_-1__id_-1' },
    ]);

    explain.afterNormal = explainLine(
      await col
        .find(publicBase)
        .sort({ createdAt: -1, _id: -1 })
        .limit(11)
        .explain('executionStats'),
    );
    explain.afterDeep = explainLine(
      await col.find(deepFilter).sort({ createdAt: -1, _id: -1 }).limit(11).explain('executionStats'),
    );

    console.log('EXPLAIN', JSON.stringify(explain, null, 2));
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