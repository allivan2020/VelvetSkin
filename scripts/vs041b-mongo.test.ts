/**
 * Isolated VS-04.1b regression: hung health/lead Mongo operations.
 * MongoMemoryReplSet + TCP proxy. No production Mongo, Atlas, or real notifications.
 */
import { randomUUID } from 'crypto';
import net from 'net';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';

const PROXY_PORT = 27271;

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
  pauseResponses = false;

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
      this.server.listen(PROXY_PORT, '127.0.0.1', () => resolve());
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
      this.server?.close(() => resolve());
      this.server = null;
    });
  }
}

async function main() {
  const telegram = { count: 0 };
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
      telegram.count += 1;
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
        status: 200,
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  process.env.TELEGRAM_BOT_TOKEN = 'test-token';
  process.env.TELEGRAM_CHAT_ID = '1000';
  process.env.TURNSTILE_SECRET_KEY = 'test-turnstile';
  process.env.GROQ_API_KEY = 'test-dummy-key';
  process.env.TELEGRAM_TIMEOUT_MS = '40';

  const replset = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  const proxy = new TcpProxy();
  await proxy.start();
  proxy.targetPort = Number(
    new URL(replset.getUri().replace('mongodb://', 'http://')).port,
  );
  process.env.MONGODB_URI =
    `mongodb://127.0.0.1:${PROXY_PORT}/velvet?directConnection=true`;

  const connectToDatabase = (await import('../src/lib/mongodb')).default;
  const { GET: healthGET, HEAD: healthHEAD } = await import(
    '../src/app/api/health/route'
  );
  const { POST: leadsPOST } = await import('../src/app/api/leads/route');
  const { healthTestHooks } = await import('../src/lib/monitor');
  const { createLeadTestHooks } = await import('../src/lib/create-lead');
  const { HEALTH_BUDGET_MS, LEAD_READ_BUDGET_MS } = await import(
    '../src/lib/mongo-abort'
  );
  const Lead = (await import('../src/models/Lead')).default;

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

  await connectToDatabase();
  const warm = await healthGET();
  assert(warm.status === 200, 'warmup health');

  async function restoreProxy() {
    proxy.resumeResponses();
    proxy.dropSockets();
    await waitUntil(
      async () => {
        try {
          return (await healthGET()).status === 200;
        } catch {
          return false;
        }
      },
      10_000,
      'proxy restore did not recover health',
    );
  }

  await run('hung GET and HEAD /api/health return 503', async () => {
    proxy.pauseResponses = true;
    const getStarted = Date.now();
    const getResponse = await healthGET();
    const getBody = (await getResponse.json()) as { ok?: boolean; db?: boolean };
    const getMs = Date.now() - getStarted;
    assert(getResponse.status === 503, `health GET ${getResponse.status}`);
    assert(getBody.db === false && getBody.ok === false, 'health GET false healthy');
    assert(getMs < HEALTH_BUDGET_MS + 1500, `health GET hung ${getMs}ms`);
    console.log(
      `METRIC hung GET health ${getMs}ms status=${getResponse.status} db=${getBody.db} readyState=${mongoose.connection.readyState}`,
    );

    const headStarted = Date.now();
    const headResponse = await healthHEAD();
    const headMs = Date.now() - headStarted;
    assert(headResponse.status === 503, `health HEAD ${headResponse.status}`);
    assert(headMs < HEALTH_BUDGET_MS + 1500, `health HEAD hung ${headMs}ms`);
    console.log(
      `METRIC hung HEAD health ${headMs}ms status=${headResponse.status} readyState=${mongoose.connection.readyState}`,
    );
    await restoreProxy();
  });

  await run('hung settings read returns unhealthy health', async () => {
    proxy.pauseResponses = true;
    const started = Date.now();
    const response = await healthGET();
    const body = (await response.json()) as { db?: boolean; ok?: boolean };
    assert(response.status === 503 && body.db === false && body.ok === false, 'settings hang');
    const settingsMs = Date.now() - started;
    assert(settingsMs < HEALTH_BUDGET_MS + 1500, 'settings hang slow');
    console.log(
      `METRIC hung settings ${settingsMs}ms status=${response.status} db=${body.db} readyState=${mongoose.connection.readyState}`,
    );
    await restoreProxy();
  });

  await run('hung countProblemDeliveries returns unhealthy health', async () => {
    healthTestHooks.afterSettings = async () => {
      proxy.pauseResponses = true;
    };
    const started = Date.now();
    const response = await healthGET();
    const body = (await response.json()) as { db?: boolean; ok?: boolean };
    healthTestHooks.afterSettings = undefined;
    assert(response.status === 503 && body.db === false && body.ok === false, 'count hang');
    const countMs = Date.now() - started;
    assert(countMs < HEALTH_BUDGET_MS + 1500, 'count hang slow');
    console.log(
      `METRIC hung count ${countMs}ms status=${response.status} db=${body.db} readyState=${mongoose.connection.readyState}`,
    );
    await restoreProxy();
  });

  await run('hung idempotency key lookup returns 503 without a lead', async () => {
    const before = await Lead.countDocuments();
    const notices = telegram.count;
    proxy.pauseResponses = true;
    const started = Date.now();
    const response = await leadsPOST(leadRequest('10.5.1.1', randomUUID()));
    const body = (await response.json()) as { error?: string; id?: string };
    assert(response.status === 503, `key lookup status ${response.status}`);
    assert(!body.id, 'key lookup returned id');
    const lookupMs = Date.now() - started;
    assert(lookupMs < LEAD_READ_BUDGET_MS + 1500, 'key lookup slow');
    console.log(
      `METRIC hung key lookup ${lookupMs}ms status=${response.status} readyState=${mongoose.connection.readyState}`,
    );
    await restoreProxy();
    assert((await Lead.countDocuments()) === before, 'key lookup created a lead');
    assert(telegram.count === notices, 'key lookup sent a notification');
  });

  await run('hung calendar read returns 503 without a lead', async () => {
    const before = await Lead.countDocuments();
    const notices = telegram.count;
    createLeadTestHooks.beforeCalendar = async () => {
      proxy.pauseResponses = true;
    };
    const started = Date.now();
    let response: Response | undefined;
    let elapsed = 0;
    try {
      response = await leadsPOST(leadRequest('10.5.1.2', randomUUID()));
      elapsed = Date.now() - started;
    } finally {
      createLeadTestHooks.beforeCalendar = undefined;
      await restoreProxy();
    }
    assert(response && response.status === 503, `calendar status ${response?.status}`);
    // Calendar abort is 7s; the catch path may spend one more abortable lookup.
    assert(
      elapsed < LEAD_READ_BUDGET_MS * 2 + 3000,
      `calendar hang slow ${elapsed}ms`,
    );
    console.log(
      `METRIC hung calendar ${elapsed}ms status=${response.status} readyState=${mongoose.connection.readyState}`,
    );
    assert((await Lead.countDocuments()) === before, 'calendar hang created a lead');
    assert(telegram.count === notices, 'calendar hang sent a notification');
  });

  await run('health and leads recover after connections resume', async () => {
    await waitUntil(
      async () => (await healthGET()).status === 200,
      10_000,
      'health did not recover',
    );
    const head = await healthHEAD();
    assert(head.status === 200, `health HEAD after recovery ${head.status}`);
    const created = await leadsPOST(leadRequest('10.5.1.3', randomUUID()));
    const createdBody = (await created.json()) as { id?: string };
    assert(created.status === 200 && createdBody.id, 'lead after recovery');
    console.log(
      `METRIC recovery health=200 lead=${created.status} leads=${await Lead.countDocuments()} telegram=${telegram.count} readyState=${mongoose.connection.readyState}`,
    );
  });

  await run('lost response after save replays one lead', async () => {
    const key = randomUUID();
    const first = await leadsPOST(leadRequest('10.5.1.4', key));
    const firstBody = (await first.json()) as { id?: string };
    assert(first.status === 200 && firstBody.id, 'lead saved before lost response');
    const notices = telegram.count;
    proxy.dropSockets();
    await restoreProxy();
    const replay = await leadsPOST(leadRequest('10.5.1.5', key));
    const replayBody = (await replay.json()) as { id?: string; replayed?: boolean };
    assert(replay.status === 200 && replayBody.id === firstBody.id, 'replay after lost response');
    assert((await Lead.countDocuments({ idempotencyKey: key })) === 1, 'duplicate after lost response');
    assert(telegram.count === notices, 'replay sent another notification');
    console.log(
      `METRIC lost response replay status=${replay.status} leads=${await Lead.countDocuments({ idempotencyKey: key })} telegramDelta=${telegram.count - notices} readyState=${mongoose.connection.readyState}`,
    );
  });

  await run('uncertain commit recovery replays the completed lead', async () => {
    const key = randomUUID();
    createLeadTestHooks.afterSave = async () => {
      throw new Error('simulated uncertain commit');
    };
    const first = await leadsPOST(leadRequest('10.5.1.6', key));
    createLeadTestHooks.afterSave = undefined;
    const firstBody = (await first.json()) as { id?: string; replayed?: boolean };
    assert(first.status === 200 && firstBody.id, `uncertain commit status ${first.status}`);
    const replay = await leadsPOST(leadRequest('10.5.1.7', key));
    const replayBody = (await replay.json()) as { id?: string };
    assert(replay.status === 200 && replayBody.id === firstBody.id, 'replay after uncertain commit');
    assert((await Lead.countDocuments({ idempotencyKey: key })) === 1, 'duplicate after uncertain commit');
    console.log(
      `METRIC uncertain commit first=${first.status} replay=${replay.status} leads=${await Lead.countDocuments({ idempotencyKey: key })} telegram=${telegram.count} readyState=${mongoose.connection.readyState}`,
    );
  });

  await run('repeated hangs do not exhaust the pool', async () => {
    for (let i = 0; i < 3; i += 1) {
      proxy.pauseResponses = true;
      const hung = await healthGET();
      assert(hung.status === 503, `repeat health hang ${i}`);
      await restoreProxy();
    }
    const client = mongoose.connection.getClient();
    const responses = await Promise.all(
      Array.from({ length: 20 }, () => healthGET()),
    );
    assert(
      responses.every((response) => response.status === 200),
      '20 parallel health checks after hangs',
    );
    assert(
      mongoose.connection.getClient() === client,
      'repeated hangs replaced the MongoClient',
    );
    console.log(
      `METRIC pool after hangs parallel=${responses.length} ok=${responses.filter((r) => r.status === 200).length} readyState=${mongoose.connection.readyState} sameClient=true`,
    );
  });

  const failed = results.filter((item) => !item.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  healthTestHooks.afterSettings = undefined;
  createLeadTestHooks.beforeCalendar = undefined;
  createLeadTestHooks.afterSave = undefined;
  await mongoose.disconnect().catch(() => undefined);
  await proxy.stop();
  await replset.stop();
  if (failed.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
