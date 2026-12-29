import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

async function main() {
  const rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  try {
    process.env.MONGODB_URI = rs.getUri('vs052c');
    const { GET: publicGet } = await import('../src/app/api/reviews/route');
    const { GET: adminGet } = await import('../src/app/api/admin/reviews/route');
    const { default: connect } = await import('../src/lib/mongodb');
    await connect();
    const col = mongoose.connection.collection('reviews');
    const get = (admin: boolean, query = '') =>
      (admin ? adminGet : publicGet)(new Request('http://localhost/api/reviews?' + query));
    const page = async (admin: boolean, query = '') => {
      const res = await get(admin, query);
      assert.equal(res.status, 200);
      const data = await res.json() as { _id: string; name: string; source?: string }[];
      assert.ok(Array.isArray(data));
      if (!admin) for (const row of data) {
        const keys = ['_id', 'createdAt', 'formattedDate', 'name', 'text'];
        if (Number(row.name.slice(5)) % 2 === 1) {
          keys.push('source');
          assert.equal(row.source, 'Сайт');
        }
        assert.deepEqual(Object.keys(row).sort(), keys.sort());
      }
      return { ids: data.map(row => row._id), cursor: res.headers.get('X-Next-Cursor') };
    };

    for (const n of [0,1,2,3,10,11,30,31,1000,50000]) {
      await col.deleteMany({});
      for (let i = 0; i < n; i += 1000) {
        await col.insertMany(Array.from({ length: Math.min(n-i,1000) }, (_, k) => ({
          name: 'Test ' + (i+k), text: k ? 'text' : 'x'.repeat(2000),
          isApproved: true, idempotencyKey: 'private',
          ...(k%2 === 1 ? { source: 'Сайт' } : {}),
          ...(k%9 === 0 ? {} : { createdAt: k%9 === 1 ? null :
            k%9 === 2 ? 'legacy' : k%9 === 3 ? '2024-01-01' : new Date(0) }),
        })));
      }
      const expected = (await col.find({}).sort({ createdAt:-1, _id:-1 }).toArray()).map(x=>String(x._id));
      for (const admin of [false,true]) {
        const size = admin ? 30 : 10;
        let batch = await page(admin);
        assert.equal(batch.ids.length, Math.min(n,size));
        assert.equal(!!batch.cursor, n > size);
        const ids = [...batch.ids];
        while (batch.cursor && (n < 50000 || ids.length === size)) {
          batch = await page(admin,'cursor='+batch.cursor);
          ids.push(...batch.ids);
          assert.ok(ids.length <= n);
        }
        assert.deepEqual(ids, expected.slice(0,n === 50000 ? 2*size : n));
      }
      if (n <= 1000) {
        let batch = await page(false,'reverse=1');
        const ids = [...batch.ids];
        while (batch.cursor) {
          batch = await page(false,'reverse=1&cursor='+batch.cursor);
          ids.push(...batch.ids);
          assert.ok(ids.length <= n);
        }
        assert.deepEqual(ids,expected.reverse());
      }
      console.log('PASS size',n);
    }

    const first = await page(false);
    const cursor = first.cursor!;
    for (const q of ['cursor=', 'cursor=!','cursor='+cursor+'!', 'limit=0','limit=1.5','limit=','limit=2&limit=2','limit=101','reverse=2']) {
      assert.equal((await get(false,q)).status,400);
      assert.equal((await get(true,q)).status,400);
    }
    assert.equal((await get(true,'cursor='+cursor)).status,400);
    assert.equal((await get(false,'reverse=1&cursor='+cursor)).status,400);
    const second = await page(false,'cursor='+cursor);
    const key = (id: string) => ({ _id: new mongoose.Types.ObjectId(id) });
    await col.deleteOne(key(first.ids[9]));
    await col.updateOne(key(second.ids[0]), { $set: { isApproved:false } });
    await col.deleteOne(key(second.ids[1]));
    const changed = await page(false,'cursor='+cursor);
    assert.deepEqual(changed.ids.slice(0,8),second.ids.slice(2));
    assert.equal((await get(true,'id='+second.ids[1])).status,404);
    assert.equal((await (await get(true,'id='+second.ids[0])).json()).review.isApproved,false);
    console.log('PASS cursor, moderation, deletion and reconciliation');
  } finally {
    await mongoose.disconnect();
    await rs.stop();
  }
}
main().catch(e=>{ console.error(e); process.exitCode=1; });
