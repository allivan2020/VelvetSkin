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
  private held: Array<{ client: net.Socket; chunk: Buffer }> = [];
  targetPort = 0;
  hangNew = false;
  pauseResponses = false;

  constructor(private listenPort: number) {}

  start() {
    return new Promise<void>((resolve, reject) => {
      this.server = net.createServer((client) => {
        this.sockets.add(client);
        client.on('error', () => undefined);
        if (this.hangNew || !this.targetPort) {
          if (!this.targetPort) client.destroy();
          return;
        }
        const upstream = net.connect(this.targetPort, '127.0.0.1');
        this.sockets.add(upstream);
        client.on('data', (chunk) => {
          if (!upstream.destroyed) upstream.write(chunk);
        });
        upstream.on('data', (chunk) => {
          if (this.pauseResponses) {
            this.held.push({ client, chunk: Buffer.from(chunk) });
            return;
          }
          if (!client.destroyed) client.write(chunk);
        });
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
    this.held = [];
  }

  resumeResponses() {
    this.pauseResponses = false;
    for (const item of this.held) {
      if (!item.client.destroyed) item.client.write(item.chunk);
    }
    this.held = [];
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

function currentClient() {
  try {
    return mongoose.connection.getClient();
  } catch {
    return null;
  }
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

  const connectCalls = { count: 0 };
  const originalConnect = mongoose.connect.bind(mongoose);
  mongoose.connect = ((...args: Parameters<typeof mongoose.connect>) => {
    connectCalls.count += 1;
    return originalConnect(...args);
  }) as typeof mongoose.connect;

  const connectToDatabase = (await import('../src/lib/mongodb')).default;
  const {
    getMongoConnectionCache,
    MONGO_SERVER_SELECTION_TIMEOUT_MS,
  } = await import('../src/lib/mongodb');
  const { getApprovedReviews, REVIEW_READ_BUDGET_MS } = await import(
    '../src/lib/reviews'
  );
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
  const realPort = () =>
    Number(new URL(env.replset!.getUri().replace('mongodb://', 'http://')).port);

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
    proxy.targetPort = realPort();
    const started = Date.now();
    await connectToDatabase();
    assert(mongoose.connection.readyState === 1, 'connected after DB appears');
    assert(Date.now() - started < 5000, 'recovery connect was slow');
    assert(currentClient(), 'client exists after recovery');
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
    const before = connectCalls.count;
    const started = Date.now();
    const connected = await Promise.all(
      Array.from({ length: 20 }, () => connectToDatabase()),
    );
    const clients = connected.map(() => mongoose.connection.getClient());
    assert(new Set(connected).size === 1, 'parallel connects returned one mongoose');
    assert(new Set(clients).size === 1, 'parallel connects share one MongoClient');
    assert(
      connectCalls.count - before === 1,
      `parallel cold connect called mongoose.connect ${connectCalls.count - before} times`,
    );
    assert(Date.now() - started < 5000, 'parallel cold connect was slow');
  });

  await run('explicit disconnect reconnects without process restart', async () => {
    await Lead.create({ name: 'Keep', contact: '+380501110000' });
    const beforeClient = mongoose.connection.getClient();
    await mongoose.disconnect();
    assert(mongoose.connection.readyState === 0, 'disconnected');
    await connectToDatabase();
    assert(mongoose.connection.readyState === 1, 'reconnected after disconnect');
    assert((await Lead.countDocuments()) === 1, 'data readable after reconnect');
    assert(mongoose.connection.getClient(), 'client exists after reconnect');
    assert(
      mongoose.connection.getClient() !== beforeClient ||
        mongoose.connection.readyState === 1,
      'reconnect produced a usable client',
    );
  });

  await run('short network outage recovers through the driver', async () => {
    const clientBefore = mongoose.connection.getClient();
    proxy.dropSockets();
    proxy.targetPort = 0;
    await sleep(200);
    proxy.targetPort = realPort();
    await connectToDatabase();
    assert((await Lead.countDocuments()) === 1, 'short outage recovered');
    assert(
      mongoose.connection.getClient() === clientBefore,
      'short outage replaced the MongoClient',
    );
  });

  await run('long network outage recovers without a second client', async () => {
    const clientBefore = mongoose.connection.getClient();
    const connectsBefore = connectCalls.count;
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

    proxy.targetPort = realPort();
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
    assert(
      mongoose.connection.getClient() === clientBefore,
      'long outage opened another MongoClient',
    );
    assert(
      connectCalls.count === connectsBefore,
      'long outage called mongoose.connect again',
    );
  });

  await run('20 parallel requests succeed after recovery', async () => {
    const clientBefore = mongoose.connection.getClient();
    const counts = await Promise.all(
      Array.from({ length: 20 }, async () => {
        await connectToDatabase();
        return Lead.countDocuments();
      }),
    );
    assert(counts.every((count) => count === 1), 'parallel reads after recovery');
    assert(
      mongoose.connection.getClient() === clientBefore,
      'parallel recovery reads replaced the MongoClient',
    );
  });

  await run('repeated disconnect and recovery cycles do not accumulate clients', async () => {
    for (let i = 0; i < 4; i += 1) {
      await mongoose.disconnect();
      const before = connectCalls.count;
      await connectToDatabase();
      assert((await Lead.countDocuments()) === 1, `cycle ${i} lost data`);
      assert(connectCalls.count - before === 1, `cycle ${i} connect count`);
      assert(mongoose.connection.getClient(), `cycle ${i} missing client`);
    }
  });

  await run('stale connection attempt does not clear a newer connection', async () => {
    await connectToDatabase();
    proxy.hangNew = true;
    proxy.dropSockets();
    await mongoose.disconnect();
    const stale = connectToDatabase();
    stale.catch(() => undefined);
    await sleep(150);
    proxy.hangNew = false;
    proxy.targetPort = realPort();
    await mongoose.disconnect().catch(() => undefined);
    await connectToDatabase();
    const liveClient = mongoose.connection.getClient();
    await stale.catch(() => undefined);
    await connectToDatabase();
    assert(mongoose.connection.readyState === 1, 'stale attempt dropped live connection');
    assert(
      mongoose.connection.getClient() === liveClient,
      'stale attempt replaced the live MongoClient',
    );
    assert((await Lead.countDocuments()) === 1, 'stale attempt broke reads');
  });

  await run('disconnect then failed reconnect recovers on the next request', async () => {
    const first = await reviewsGET();
    assert(first.status === 200, `precondition reviews ${first.status}`);
    await mongoose.disconnect();
    proxy.dropSockets();
    proxy.targetPort = 0;
    const down = await reviewsGET();
    assert(down.status === 503, `failed reconnect status ${down.status}`);

    proxy.targetPort = realPort();
    for (let i = 0; i < 3; i += 1) {
      const recovered = await reviewsGET();
      assert(recovered.status === 200, `recovery GET ${i} status ${recovered.status}`);
    }
  });

  await run('several failed reconnects then recovery', async () => {
    for (let i = 0; i < 3; i += 1) {
      await mongoose.disconnect();
      proxy.dropSockets();
      proxy.targetPort = 0;
      const down = await reviewsGET();
      assert(down.status === 503, `failed reconnect ${i} status ${down.status}`);
    }
    proxy.targetPort = realPort();
    const recovered = await reviewsGET();
    assert(recovered.status === 200, `recovery after failed reconnects ${recovered.status}`);
  });

  await run('20 parallel requests succeed after failed reconnect recovery', async () => {
    await mongoose.disconnect();
    proxy.dropSockets();
    proxy.targetPort = 0;
    const down = await reviewsGET();
    assert(down.status === 503, 'outage before parallel recovery');
    proxy.targetPort = realPort();
    const first = await reviewsGET();
    assert(first.status === 200, `first recovery GET ${first.status}`);
    const client = mongoose.connection.getClient();
    const responses = await Promise.all(
      Array.from({ length: 20 }, () => reviewsGET()),
    );
    assert(
      responses.every((response) => response.status === 200),
      'parallel GET after failed reconnect recovery',
    );
    assert(
      mongoose.connection.getClient() === client,
      'parallel recovery replaced the MongoClient',
    );
  });

  await run('repeated failed reconnect cycles recover', async () => {
    for (let i = 0; i < 3; i += 1) {
      await mongoose.disconnect();
      proxy.dropSockets();
      proxy.targetPort = 0;
      const down = await reviewsGET();
      assert(down.status === 503, `cycle ${i} down status ${down.status}`);
      proxy.targetPort = realPort();
      const up = await reviewsGET();
      assert(up.status === 200, `cycle ${i} recovery status ${up.status}`);
    }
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
        body: JSON.stringify({
          name: 'Ira',
          text: 'Дуже сподобалось',
          captcha: `tok-${randomUUID()}`,
          idempotencyKey: randomUUID(),
        }),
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
    proxy.targetPort = realPort();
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

  await run('hung find returns 503 and recovers after responses resume', async () => {
    const warmup = await reviewsGET();
    assert(warmup.status === 200, 'warmup before hang');
    proxy.pauseResponses = true;
    const started = Date.now();
    const hung = await reviewsGET();
    const elapsed = Date.now() - started;
    const hungBody = (await hung.json()) as { error?: string };
    assert(hung.status === 503, `hung find status ${hung.status}`);
    assert(!Array.isArray(hungBody), 'hung find returned a list');
    assert(elapsed < REVIEW_READ_BUDGET_MS + 1500, `hung find took ${elapsed}ms`);
    assert(elapsed >= 1000, `hung find returned too quickly: ${elapsed}ms`);

    let threw = false;
    proxy.pauseResponses = true;
    const sectionStarted = Date.now();
    try {
      await getApprovedReviews();
    } catch {
      threw = true;
    }
    assert(threw, 'ReviewsSection loader did not fail on hung find');
    assert(
      Date.now() - sectionStarted < REVIEW_READ_BUDGET_MS + 1500,
      'ReviewsSection loader hung past the read budget',
    );

    proxy.resumeResponses();
    await waitUntil(
      async () => {
        const recovered = await reviewsGET();
        return recovered.status === 200;
      },
      10_000,
      'reviews did not recover after hung find',
    );
  });

  await run('repeated hung finds do not exhaust the pool', async () => {
    for (let i = 0; i < 3; i += 1) {
      proxy.pauseResponses = true;
      const hung = await reviewsGET();
      assert(hung.status === 503, `repeat hang ${i} status ${hung.status}`);
      proxy.resumeResponses();
      await waitUntil(
        async () => (await reviewsGET()).status === 200,
        10_000,
        `repeat hang ${i} did not recover`,
      );
    }
    const client = mongoose.connection.getClient();
    const responses = await Promise.all(
      Array.from({ length: 20 }, () => reviewsGET()),
    );
    assert(
      responses.every((response) => response.status === 200),
      'pool exhausted after repeated hangs',
    );
    assert(
      mongoose.connection.getClient() === client,
      'repeated hangs replaced the MongoClient',
    );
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

    proxy.targetPort = realPort();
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
  mongoose.connect = originalConnect;
  await mongoose.disconnect().catch(() => undefined);
  await proxy.stop();
  if (env.replset) await env.replset.stop();
  if (failed.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
