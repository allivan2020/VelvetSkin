/**
 * VS-05.3b regressions (scalar $expr, opaque cursors, explain).
 */
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

const BSON = mongoose.mongo.BSON;
const SECRET = 'VS053B_SECRET_MARKER';
const WALK_GUARD = 50_000;

async function walkApi(
  get: (q: string) => Promise<Response>,
  prefix: string,
  maxSteps = WALK_GUARD,
): Promise<{ ids: string[]; cursors: string[]; bodies: string[] }> {
  const ids: string[] = [];
  const cursors: string[] = [];
  const bodies: string[] = [];
  let cursor: string | null = null;
  for (let step = 0; step < maxSteps; step++) {
    const parts: string[] = [prefix, cursor ? `cursor=${encodeURIComponent(cursor)}` : ''].filter(
      Boolean,
    );
    const res = await get(parts.join('&'));
    const text = await res.text();
    bodies.push(text);
    assert.equal(res.status, 200, `step ${step} ${parts.join('&')}`);
    const data = JSON.parse(text) as { _id: string }[];
    ids.push(...data.map((r) => r._id));
    cursor = res.headers.get('X-Next-Cursor');
    if (cursor) cursors.push(cursor);
    if (!cursor) break;
  }
  assert.ok(ids.length < maxSteps || !cursor, 'walk guard');
  return { ids, cursors, bodies };
}

async function main() {
  const rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const explainTable: Record<string, unknown> = {};

  try {
    process.env.MONGODB_URI = rs.getUri('vs053b');
    const helpers = await import('./review-test-helpers');
    const { expectedReviewWalkIds, reviewFilter, scalarStreamFilter, arrayPhaseFilter, timeExplain, walkExplainStages } =
      helpers;
    const { readReviewPage } = await import('../src/lib/reviews');
    const { decodeReviewCursor } = await import('../src/lib/review-cursor');
    const { normalizeAcceptedDateString } = await import('../src/lib/review-date');
    const connectToDatabase = (await import('../src/lib/mongodb')).default;
    const { GET: publicGet } = await import('../src/app/api/reviews/route');
    const { GET: adminGet } = await import('../src/app/api/admin/reviews/route');
    await connectToDatabase();
    const col = mongoose.connection.collection('reviews');
    const get = (admin: boolean, query = '') =>
      (admin ? adminGet : publicGet)(new Request(`http://localhost/api/reviews?${query}`));

    assert.equal(normalizeAcceptedDateString('2024-01-01'), '2024-01-01');
    assert.equal(normalizeAcceptedDateString('2024-02-31'), null);
    assert.equal(normalizeAcceptedDateString('1'), null);

    await run('oversized string and object on boundary — full walk', async () => {
      await col.deleteMany({});
      await col.insertMany([
        { name: 'a', text: 'x', isApproved: true, createdAt: new Date('2024-01-06') },
        { name: 'b', text: 'x', isApproved: true, createdAt: new Date('2024-01-05') },
        { name: 'bigstr', text: 'x', isApproved: true, createdAt: 'y'.repeat(3000) },
        { name: 'c', text: 'x', isApproved: true, createdAt: 42 },
        { name: 'bigobj', text: 'x', isApproved: true, createdAt: { a: 'x'.repeat(4000) } },
        { name: 'd', text: 'x', isApproved: true, createdAt: null },
      ]);
      const expected = await expectedReviewWalkIds(col, { isApproved: true }, false);
      assert.equal(expected.length, 6);
      const walked = await walkApi((q) => get(false, q), '');
      assert.deepEqual(walked.ids, expected);
      for (const c of walked.cursors) assert.ok(c.length > 0);
    });

    await run('BSONRegExp cursors do not loop', async () => {
      await col.deleteMany({});
      await col.insertMany([
        { name: 'r1', text: 'x', isApproved: true, createdAt: new BSON.BSONRegExp('a', 'x') },
        { name: 'r2', text: 'x', isApproved: true, createdAt: new BSON.BSONRegExp('a', 'x') },
        { name: 'r3', text: 'x', isApproved: true, createdAt: new BSON.BSONRegExp('', '') },
        { name: 'tail', text: 'x', isApproved: true, createdAt: new Date(0) },
      ]);
      const expected = await expectedReviewWalkIds(col, { isApproved: true }, false);
      const walked = await walkApi((q) => get(false, 'limit=1&' + q), '');
      assert.deepEqual(walked.ids, expected);
    });

    await run('cursor leak + tamper + anchor deletion', async () => {
      await col.deleteMany({});
      const markerId = new mongoose.Types.ObjectId();
      await col.insertMany([
        {
          _id: markerId,
          name: 'obj',
          text: 'x',
          isApproved: true,
          createdAt: { [SECRET]: true, n: 1 },
        },
        { name: 'regex', text: 'x', isApproved: true, createdAt: /z/i },
      ]);
      const walked = await walkApi((q) => get(false, 'limit=1&' + q), '');
      const joined = walked.cursors.join('|');
      assert.ok(!joined.includes(SECRET));
      assert.ok(walked.cursors.some((c) => c.startsWith('o.')));
      for (const b of walked.bodies) assert.ok(!b.includes(SECRET));
      const crmWalk = await walkApi((q) => get(true, 'limit=1&' + q), '');
      for (const b of crmWalk.bodies) assert.ok(!b.includes(SECRET));

      const opaque = walked.cursors.find((c) => c.startsWith('o.'))!;
      const raw = opaque.slice(2);
      const buf = Buffer.from(raw, 'base64url');
      buf[buf.length - 1] ^= 0xff;
      const tampered = 'o.' + buf.toString('base64url');
      assert.equal((await get(false, `cursor=${encodeURIComponent(tampered)}`)).status, 400);
      assert.equal((await get(true, `cursor=${encodeURIComponent(tampered)}`)).status, 400);
      assert.equal(
        (await get(false, `reverse=1&cursor=${encodeURIComponent(tampered)}`)).status,
        400,
      );

      const { encodeAnchorReviewCursor } = await import('../src/lib/review-cursor-crypto');
      const anchorToken = encodeAnchorReviewCursor(false, false, markerId)!;
      await col.deleteOne({ _id: markerId });
      const stale = await get(false, `cursor=${encodeURIComponent(anchorToken)}`);
      assert.equal(stale.status, 400);
    });

    await run('mixed corpus limits indexed and not', async () => {
      const seedMixed = async () => {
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
          { tag: 'obj', isApproved: true, text: 'x', createdAt: { '$x': 1, [SECRET]: 1 } },
          { tag: 'str', isApproved: true, text: 'x', createdAt: 'legacy' },
          { tag: 'num-a', isApproved: true, text: 'x', createdAt: 42 },
          { tag: 'num-b', isApproved: true, text: 'x', createdAt: 7 },
          { tag: 'nan', isApproved: true, text: 'x', createdAt: new Date(NaN) },
          { tag: 'min', isApproved: true, text: 'x', createdAt: new BSON.MinKey() },
          { tag: 'max', isApproved: true, text: 'x', createdAt: new BSON.MaxKey() },
          { tag: 'code', isApproved: true, text: 'x', createdAt: new BSON.Code('x') },
          {
            tag: 'long-a',
            isApproved: true,
            text: 'x',
            createdAt: BSON.Long.fromString('9007199254740994'),
          },
          {
            tag: 'long-b',
            isApproved: true,
            text: 'x',
            createdAt: BSON.Long.fromString('9007199254740995'),
          },
          { tag: 'null-a', isApproved: true, text: 'x', createdAt: null },
          { tag: 'null-b', isApproved: true, text: 'x' },
          { tag: 'arr', isApproved: true, text: 'x', createdAt: [1, new Date(0)] },
          { tag: 'hidden', isApproved: false, text: 'x', createdAt: new Date() },
        ];
        await col.insertMany(docs);
      };
      for (const withIdx of [false, true]) {
        await seedMixed();
        if (withIdx) {
          await col.createIndexes([
            { key: { createdAt: -1, _id: -1 } },
            { key: { isApproved: 1, createdAt: -1, _id: -1 } },
          ]);
        }
        for (const admin of [false, true]) {
          for (const reverse of admin ? [false] : [false, true]) {
            const prefix = reverse ? 'reverse=1' : '';
            const filter = admin ? {} : { isApproved: true };
            const expected = await expectedReviewWalkIds(col, filter, reverse);
            for (const limit of [1, 2, 3, 10]) {
              let cursor: string | null = null;
              const ids: string[] = [];
              for (let g = 0; g < WALK_GUARD; g++) {
                const q = [prefix, `limit=${limit}`, cursor ? `cursor=${encodeURIComponent(cursor)}` : '']
                  .filter(Boolean)
                  .join('&');
                const res = await get(admin, q);
                assert.equal(res.status, 200);
                const chunk = (await res.json()) as { _id: string }[];
                ids.push(...chunk.map((r) => r._id));
                cursor = res.headers.get('X-Next-Cursor');
                if (!cursor) break;
              }
              assert.deepEqual(ids, expected);
            }
          }
        }
      }
    });

    await run('explain pure Date 50k (before array seed)', async () => {
      await col.deleteMany({});
      await col.dropIndexes();
      const bulk = Array.from({ length: 50_000 }, (_, i) => ({
        name: `E${i}`,
        text: 'x',
        isApproved: i % 5 !== 0,
        createdAt: new Date(2020, 0, 1 + (i % 400)),
      }));
      for (let i = 0; i < bulk.length; i += 2500) {
        await col.insertMany(bulk.slice(i, i + 2500));
      }
      const pub = { isApproved: true };
      const legacyQ = reviewFilter(false);
      const scalarQ = scalarStreamFilter(pub, null, false);
      const deepRow = await col.find(pub).sort({ createdAt: -1, _id: -1 }).skip(25_000).limit(1).next();
      assert.ok(deepRow);
      const scalarDeep = scalarStreamFilter(
        pub,
        { kind: 'legacy', legacyKind: 'date', createdAt: deepRow.createdAt as Date, _id: deepRow._id },
        false,
      );
      const sortDesc = { createdAt: -1 as const, _id: -1 as const };
      explainTable.legacyFirstBefore = await timeExplain(col, legacyQ, sortDesc, 11, 2);
      explainTable.scalarPubFirstBefore = await timeExplain(col, scalarQ, sortDesc, 11, 2);
      explainTable.scalarPubDeepBefore = await timeExplain(col, scalarDeep, sortDesc, 11, 2);

      await col.createIndexes([
        { key: { createdAt: -1, _id: -1 }, name: 'createdAt_-1__id_-1' },
        { key: { isApproved: 1, createdAt: -1, _id: -1 }, name: 'isApproved_1_createdAt_-1__id_-1' },
      ]);

      explainTable.scalarPubFirstAfter = await timeExplain(col, scalarQ, sortDesc, 11);
      explainTable.scalarPubDeepAfter = await timeExplain(col, scalarDeep, sortDesc, 11);
      explainTable.scalarCrmFirstAfter = await timeExplain(
        col,
        scalarStreamFilter({}, null, false),
        sortDesc,
        31,
      );
      const revScalar = scalarStreamFilter(pub, null, true);
      explainTable.scalarPubRevFirstAfter = await timeExplain(
        col,
        revScalar,
        { createdAt: 1, _id: 1 },
        11,
      );
      explainTable.arrayPhaseAfter = walkExplainStages(
        await col
          .find(arrayPhaseFilter(pub, null, false))
          .sort({ _id: -1 })
          .limit(11)
          .explain('executionStats'),
      );
      const afterFirst = explainTable.scalarPubFirstAfter as { sample: { examined: number } };
      const afterDeep = explainTable.scalarPubDeepAfter as { sample: { examined: number } };
      assert.ok(afterFirst.sample.examined <= 50);
      assert.ok(afterDeep.sample.examined <= 50);
    });

    async function walkReadPage(admin: boolean, reverse: boolean, limit: number, maxSteps = 10_000) {
      const ids: string[] = [];
      let pageOpts: {
        admin: boolean;
        limit: number;
        reverse: boolean;
        cursor?: import('../src/lib/review-query').ReviewCursorKey;
      } = { admin, limit, reverse };
      for (let g = 0; g < maxSteps; g++) {
        const { rows, nextCursor } = await readReviewPage(pageOpts);
        ids.push(...rows.map((r) => String(r._id)));
        if (!nextCursor) break;
        const key = decodeReviewCursor(nextCursor, admin, reverse);
        assert.ok(key);
        pageOpts = { admin, limit, reverse, cursor: key };
      }
      return ids;
    }

    await run('50k dates plus rare values + array — full walks', async () => {
      await col.insertOne({
        name: 'rare-num',
        text: 'x',
        isApproved: true,
        createdAt: 99,
      });
      await col.insertOne({
        name: 'rare-arr',
        text: 'x',
        isApproved: true,
        createdAt: [9],
      });
      const pubExp = await expectedReviewWalkIds(col, { isApproved: true }, false);
      const pub = await walkReadPage(false, false, 500);
      assert.deepEqual(pub, pubExp);
      const revExp = await expectedReviewWalkIds(col, { isApproved: true }, true);
      const rev = await walkReadPage(false, true, 500);
      assert.deepEqual(rev, revExp);
      const crmExp = await expectedReviewWalkIds(col, {}, false);
      const crm = await walkReadPage(true, false, 500);
      assert.deepEqual(crm, crmExp);
    });

    let finds = 0;
    const prevDbg = mongoose.get('debug');
    mongoose.set('debug', (_c: string, method: string) => {
      if (method === 'find') finds += 1;
    });
  await run('ordinary page one find', async () => {
      finds = 0;
      await col.deleteMany({});
      for (let i = 0; i < 15; i++) {
        await col.insertOne({
          name: `D${i}`,
          text: 'x',
          isApproved: true,
          createdAt: new Date(2024, 3, i + 1),
        });
      }
      const page = await readReviewPage({ admin: false, limit: 10, reverse: false });
      assert.equal(page.rows.length, 10);
      assert.equal(finds, 1);
    });
    mongoose.set('debug', prevDbg);

    console.log('EXPLAIN_TABLE', JSON.stringify(explainTable, null, 2));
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