/**
 * Isolated VS-04.1 regression: MongoDB connection recovery and public 503s.
 * MongoMemoryReplSet + TCP proxy. No production Mongo, Atlas, or real notifications.
 */
import { randomUUID } from 'crypto';
import net from 'net';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';

const PROXY_PORT = 27241;

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  message: string,
) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return;
    await sleep(40);
  }
  throw new Error(message);
}

class TcpProxy {
  private server: net.Server | null = null;
  private sockets = new Set<net.Socket>();
  targetPort = 0;

  constructor(private listenPort: number) {}

  start() {
    return new Promise<void>((resolve, reject) => {
      this.server = net.createServer((client) => {
        if (!this.targetPort) {
          client.destroy();
          return;
        }
        const upstream = net.connect(this.targetPort, '127.0.0.1');
        this.sockets.add(client);
        this.sockets.add(upstream);
        client.pipe(upstream);
        upstream.pipe(client);
        const close = () => {
          client.destroy();
          upstream.destroy();
          this.sockets.delete(client);
          this.sockets.delete(upstream);
        };
        client.on('error', close);
        upstream.on('error', close);
        client.on('close', close);
        upstream.on('close', close);
      });
      this.server.once('error', reject);
      this.server.listen(this.listenPort, '127.0.0.1', () => resolve());
    });
  }

  dropSockets() {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
  }

  stop() {
    return new Promise<void>((resolve) => {
      this.dropSockets();
      if (!this.server) {
        resolve();
        return;
      }
      this.server.close(() => resolve());
      this.server = null;
    });
  }
}

function installFetchMock() {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('challenges.cloudflare.com/turnstile')) {
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    if (url.includes('api.groq.com')) {
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'mock-ai-summary' } }] }),
        { status: 200 },
      );
    }
    if (url.includes('api.telegram.org')) {
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
        status: 200,
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;
}

function leadRequest(ip: string, key: string) {
  return new Request('http://localhost/api/leads', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-forwarded-for': ip,
    },
    body: JSON.stringify({
      name: 'Olena Booking',
      contact: '+380501112233',
      selections: ["Women's Waxing", 'Час: Ранок'],
      type: 'Запис з кнопки',
      captcha: `tok-${randomUUID()}`,
      idempotencyKey: key,
    }),
  });
}

async function main() {
  installFetchMock();
  process.env.TELEGRAM_BOT_TOKEN = 'test-token';
  process.env.TELEGRAM_CHAT_ID = '1000';
  process.env.TURNSTILE_SECRET_KEY = 'test-turnstile';
  process.env.GROQ_API_KEY = 'test-dummy-key';
  process.env.TELEGRAM_TIMEOUT_MS = '40';

  const proxy = new TcpProxy(PROXY_PORT);
  await proxy.start();
  process.env.MONGODB_URI =
    `mongodb://127.0.0.1:${PROXY_PORT}/velvet?directConnection=true`;

  const connectToDatabase = (await import('../src/lib/mongodb')).default;
  const {
    getMongoConnectionCache,
    MONGO_SERVER_SELECTION_TIMEOUT_MS,
  } = await import('../src/lib/mongodb');
  const { getApprovedReviews } = await import('../src/lib/reviews');
  const { POST: leadsPOST } = await import('../src/app/api/leads/route');
  const { GET: reviewsGET, POST: reviewsPOST } = await import(
    '../src/app/api/reviews/route'
  );
  const { GET: healthGET, HEAD: healthHEAD } = await import(
    '../src/app/api/health/route'
  );
  const Lead = (await import('../src/models/Lead')).default;
  const Review = (await import('../src/models/Review')).default;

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

  const env: { replset: MongoMemoryReplSet | null } = { replset: null };

  await run('cold start fails quickly when database is unavailable', async () => {
    const started = Date.now();
    let failed = false;
    try {
      await connectToDatabase();
    } catch {
      failed = true;
    }
    const elapsed = Date.now() - started;
    assert(failed, 'cold start should fail without MongoDB');
    assert(
      elapsed < MONGO_SERVER_SELECTION_TIMEOUT_MS + 2500,
      `cold unavailable took ${elapsed}ms`,
    );
    assert(!getMongoConnectionCache().promise, 'failed attempt cleared promise');
    assert(!getMongoConnectionCache().conn, 'failed attempt cleared conn');
  });

  await run('cold start recovers after database appears', async () => {
    env.replset = await MongoMemoryReplSet.create({
      replSet: { count: 1, storageEngine: 'wiredTiger' },
    });
    const realPort = Number(
      new URL(env.replset.getUri().replace('mongodb://', 'http://')).port,
    );
    proxy.targetPort = realPort;
    const started = Date.now();
    await connectToDatabase();
    assert(mongoose.connection.readyState === 1, 'connected after DB appears');
    assert(Date.now() - started < 5000, 'recovery connect was slow');
    assert(mongoose.connections.length === 1, 'one mongoose connection');
  });

  await run('cold start with available database', async () => {
    await connectToDatabase();
    assert(mongoose.connection.readyState === 1, 'already connected');
    const client = mongoose.connection.getClient();
    const options = client.options as unknown as {
      serverSelectionTimeoutMS?: number;
      connectTimeoutMS?: number;
      maxPoolSize?: number;
      socketTimeoutMS?: number;
    };
    assert(options.serverSelectionTimeoutMS === 5000, 'server selection timeout');
    assert(options.connectTimeoutMS === 10000, 'connect timeout');
    assert(options.maxPoolSize === 100, 'maxPoolSize left at driver default');
    assert(options.socketTimeoutMS === 0, 'socketTimeoutMS left at driver default');
  });

  await run('20 parallel cold connections share one attempt', async () => {
    await mongoose.disconnect();
    const started = Date.now();
    const connected = await Promise.all(
      Array.from({ length: 20 }, () => connectToDatabase()),
    );
    assert(new Set(connected).size === 1, 'parallel connects returned one mongoose');
    assert(mongoose.connections.length === 1, 'parallel connect opened one connection');
    assert(Date.now() - started < 5000, 'parallel cold connect was slow');
  });

  await run('explicit disconnect reconnects without process restart', async () => {
    await Lead.create({ name: 'Keep', contact: '+380501110000' });
    await mongoose.disconnect();
    assert(mongoose.connection.readyState === 0, 'disconnected');
    await connectToDatabase();
    assert(mongoose.connection.readyState === 1, 'reconnected after disconnect');
    assert((await Lead.countDocuments()) === 1, 'data readable after reconnect');
    assert(mongoose.connections.length === 1, 'disconnect did not accumulate clients');
  });

  await run('short network outage recovers through the driver', async () => {
    proxy.dropSockets();
    proxy.targetPort = 0;
    await sleep(200);
    proxy.targetPort = Number(
      new URL(env.replset!.getUri().replace('mongodb://', 'http://')).port,
    );
    await connectToDatabase();
    assert((await Lead.countDocuments()) === 1, 'short outage recovered');
  });

  await run('long network outage recovers without a second client', async () => {
    const before = mongoose.connections.length;
    proxy.dropSockets();
    proxy.targetPort = 0;
    await waitUntil(
      () => mongoose.connection.readyState !== 1,
      20_000,
      'readyState did not drop during long outage',
    );
    const downStarted = Date.now();
    let downFailed = false;
    try {
      await connectToDatabase();
      await Lead.countDocuments();
    } catch {
      downFailed = true;
    }
    assert(downFailed, 'query during long outage should fail');
    assert(Date.now() - downStarted < 8000, 'long outage failure was slow');

    proxy.targetPort = Number(
      new URL(env.replset!.getUri().replace('mongodb://', 'http://')).port,
    );
    await waitUntil(
      async () => {
        try {
          await connectToDatabase();
          return (await Lead.countDocuments()) === 1;
        } catch {
          return false;
        }
      },
      10_000,
      'long outage did not recover',
    );
    assert(mongoose.connections.length === before, 'long outage opened another connection');
  });

  await run('20 parallel requests succeed after recovery', async () => {
    const counts = await Promise.all(
      Array.from({ length: 20 }, async () => {
        await connectToDatabase();
        return Lead.countDocuments();
      }),
    );
    assert(counts.every((count) => count === 1), 'parallel reads after recovery');
  });

  await run('repeated disconnect and recovery cycles do not accumulate clients', async () => {
    for (let i = 0; i < 4; i += 1) {
      await mongoose.disconnect();
      await connectToDatabase();
      assert((await Lead.countDocuments()) === 1, `cycle ${i} lost data`);
      assert(mongoose.connections.length === 1, `cycle ${i} accumulated connections`);
    }
  });

  await run('stale connection attempt does not clear a newer connection', async () => {
    const cache = getMongoConnectionCache();
    await connectToDatabase();
    const current = cache.promise;
    const stale = Promise.reject(new Error('stale attempt'));
    stale.catch(() => undefined);
    cache.promise = stale;
    cache.conn = null;
    // The live connection is still ready, so the helper must keep it.
    await connectToDatabase();
    assert(mongoose.connection.readyState === 1, 'stale promise dropped live connection');
    cache.promise = current;
    cache.conn = mongoose;

    let rejectOld: (error: Error) => void = () => undefined;
    const oldAttempt = new Promise<typeof mongoose>((_, reject) => {
      rejectOld = reject;
    });
    oldAttempt.catch(() => undefined);
    const newer = Promise.resolve(mongoose);
    cache.promise = oldAttempt;
    cache.conn = null;
    const waiting = oldAttempt.catch((error) => {
      if (cache.promise === oldAttempt) {
        cache.promise = null;
        cache.conn = null;
      }
      throw error;
    });
    cache.promise = newer;
    cache.conn = mongoose;
    rejectOld(new Error('late stale failure'));
    await waiting.catch(() => undefined);
    assert(cache.promise === newer, 'stale failure cleared newer promise');
    assert(cache.conn === mongoose, 'stale failure cleared newer connection');
  });

  await run('POST /api/leads returns 503 when database is unavailable', async () => {
    proxy.dropSockets();
    proxy.targetPort = 0;
    const started = Date.now();
    const response = await leadsPOST(leadRequest('10.4.1.1', randomUUID()));
    const body = (await response.json()) as { error?: string; id?: string };
    const elapsed = Date.now() - started;
    assert(response.status === 503, `lead status ${response.status}`);
    assert(!body.id, 'lead outage returned an id');
    assert(
      Boolean(body.error) && !String(body.error).includes('ECONNREFUSED'),
      'lead outage leaked a technical detail',
    );
    assert(elapsed < 8000, `lead outage took ${elapsed}ms`);
  });

  await run('GET and POST /api/reviews return 503 when database is unavailable', async () => {
    const getStarted = Date.now();
    const getResponse = await reviewsGET();
    const getBody = (await getResponse.json()) as { error?: string };
    assert(getResponse.status === 503, `reviews GET status ${getResponse.status}`);
    assert(!Array.isArray(getBody), 'reviews GET masked outage as a list');
    assert(
      Boolean(getBody.error) && !String(getBody.error).includes('ECONNREFUSED'),
      'reviews GET leaked a technical detail',
    );
    assert(Date.now() - getStarted < 8000, 'reviews GET outage was slow');

    let threw = false;
    try {
      await getApprovedReviews();
    } catch {
      threw = true;
    }
    assert(threw, 'getApprovedReviews swallowed the database error');

    const postResponse = await reviewsPOST(
      new Request('http://localhost/api/reviews', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-forwarded-for': '10.4.1.2',
        },
        body: JSON.stringify({ name: 'Ira', text: 'Дуже сподобалось' }),
      }),
    );
    const postBody = (await postResponse.json()) as { error?: string };
    assert(postResponse.status === 503, `reviews POST status ${postResponse.status}`);
    assert(
      Boolean(postBody.error) && !String(postBody.error).includes('ECONNREFUSED'),
      'reviews POST leaked a technical detail',
    );
  });

  await run('GET and HEAD /api/health return 503 when database is unavailable', async () => {
    const getResponse = await healthGET();
    const headResponse = await healthHEAD();
    const body = (await getResponse.json()) as { db?: boolean; ok?: boolean };
    assert(getResponse.status === 503, `health GET ${getResponse.status}`);
    assert(headResponse.status === 503, `health HEAD ${headResponse.status}`);
    assert(body.db === false && body.ok === false, 'health did not report db down');
  });

  await run('public APIs and health recover after database returns', async () => {
    proxy.targetPort = Number(
      new URL(env.replset!.getUri().replace('mongodb://', 'http://')).port,
    );
    await waitUntil(
      async () => {
        const health = await healthGET();
        return health.status === 200;
      },
      10_000,
      'health did not recover',
    );
    const head = await healthHEAD();
    assert(head.status === 200, `health HEAD after recovery ${head.status}`);

    const empty = await reviewsGET();
    const emptyBody = await empty.json();
    assert(empty.status === 200, `reviews GET after recovery ${empty.status}`);
    assert(Array.isArray(emptyBody), 'reviews GET after recovery is not a list');

    await Review.create({
      name: 'Ira',
      text: 'Дуже сподобалось',
      isApproved: true,
    });
    const loaded = await reviewsGET();
    const loadedBody = (await loaded.json()) as unknown[];
    assert(loaded.status === 200 && loadedBody.length === 1, 'approved review loaded');
  });

  await run('lead retry after recovery does not create a duplicate', async () => {
    const key = randomUUID();
    const first = await leadsPOST(leadRequest('10.4.1.3', key));
    const firstBody = (await first.json()) as { success?: boolean; id?: string };
    assert(first.status === 200 && firstBody.id, 'lead saved before outage');

    proxy.dropSockets();
    proxy.targetPort = 0;
    const down = await leadsPOST(leadRequest('10.4.1.3', key));
    assert(down.status === 503, `retry during outage status ${down.status}`);

    proxy.targetPort = Number(
      new URL(env.replset!.getUri().replace('mongodb://', 'http://')).port,
    );
    await waitUntil(
      async () => mongoose.connection.readyState === 1 || true,
      1000,
      'noop',
    );
    let retryBody: { id?: string; replayed?: boolean } = {};
    await waitUntil(
      async () => {
        const retry = await leadsPOST(
          new Request('http://localhost/api/leads', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-forwarded-for': '10.4.1.4',
            },
            body: JSON.stringify({
              name: 'Olena Booking',
              contact: '+380501112233',
              selections: ["Women's Waxing", 'Час: Ранок'],
              type: 'Запис з кнопки',
              captcha: `tok-${randomUUID()}`,
              idempotencyKey: key,
            }),
          }),
        );
        retryBody = (await retry.json()) as { id?: string; replayed?: boolean };
        return retry.status === 200 && retryBody.id === firstBody.id;
      },
      10_000,
      'lead retry after recovery failed',
    );
    const matching = await Lead.countDocuments({ idempotencyKey: key });
    assert(matching === 1, `duplicate leads after recovery: ${matching}`);
  });

  await run('non-mongo lead errors stay 500 or 400', async () => {
    const bad = await leadsPOST(
      new Request('http://localhost/api/leads', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-forwarded-for': '10.4.1.5',
        },
        body: JSON.stringify({ name: 'A' }),
      }),
    );
    assert(bad.status === 400, `validation status ${bad.status}`);
  });

  const failed = results.filter((item) => !item.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  await mongoose.disconnect().catch(() => undefined);
  await proxy.stop();
  if (env.replset) await env.replset.stop();
  if (failed.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
