/** Pre-fix reproduction: 12 Date + 5 numeric createdAt — cursor walk should return 17. */
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

async function walkPublic(cursor: string | null, collected: string[]) {
  const { GET } = await import('../src/app/api/reviews/route');
  const q = cursor ? `cursor=${cursor}` : '';
  const res = await GET(new Request(`http://localhost/api/reviews?${q}`));
  assert.equal(res.status, 200);
  const data = (await res.json()) as { _id: string }[];
  collected.push(...data.map((r) => r._id));
  return res.headers.get('X-Next-Cursor');
}

async function main() {
  const rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  try {
    process.env.MONGODB_URI = rs.getUri('repro053b');
    const { default: connect } = await import('../src/lib/mongodb');
    await connect();
    const col = mongoose.connection.collection('reviews');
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
    const expected = (await col.find({ isApproved: true }).sort({ createdAt: -1, _id: -1 }).toArray()).map(
      (x) => String(x._id),
    );
    console.log('native sort count', expected.length, 'types sample', expected.length);

    const ids: string[] = [];
    let cur: string | null = null;
    for (let guard = 0; guard < 50; guard++) {
      cur = await walkPublic(cur, ids);
      if (!cur) break;
    }
    console.log('walked', ids.length, 'expected', expected.length);
    console.log('missing', expected.filter((id) => !ids.includes(id)).length);
    if (ids.length !== expected.length) {
      console.log('DEFECT REPRODUCED: cursor walk', ids.length, 'of', expected.length);
      process.exitCode = 0;
      return;
    }
    console.log('unexpected: no defect');
  } finally {
    await mongoose.disconnect();
    await rs.stop();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});