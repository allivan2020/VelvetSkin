import mongoose from 'mongoose';

const MONGODB_URI = process.env.MONGODB_URI!;

if (!MONGODB_URI) {
  throw new Error('Будь ласка, додайте MONGODB_URI у файл .env.local');
}

/**
 * A public request should fail quickly when MongoDB cannot be selected.
 * The driver default is 30s, which holds a Vercel isolate for the whole outage.
 */
export const MONGO_SERVER_SELECTION_TIMEOUT_MS = 5_000;

/**
 * One TCP/TLS handshake to Atlas can take longer than a local refusal, so this
 * stays above a normal successful connect and below the driver default of 30s.
 * Server selection still ends the request at MONGO_SERVER_SELECTION_TIMEOUT_MS.
 */
export const MONGO_CONNECT_TIMEOUT_MS = 10_000;

const CONNECT_OPTIONS = {
  bufferCommands: false,
  serverSelectionTimeoutMS: MONGO_SERVER_SELECTION_TIMEOUT_MS,
  connectTimeoutMS: MONGO_CONNECT_TIMEOUT_MS,
};

interface MongooseCache {
  conn: typeof mongoose | null;
  promise: Promise<typeof mongoose> | null;
}

declare global {
  var mongoose: MongooseCache;
}

let cached = global.mongoose;

if (!cached) {
  cached = global.mongoose = { conn: null, promise: null };
}

// The MongoClient that last completed a successful open.
// A failed reconnect must not keep waiting on a client that never became ready.
// A later network drop on this same client is left to the driver's reconnect.
let openedClient: ReturnType<mongoose.Connection['getClient']> | null = null;

export class MongoUnavailableError extends Error {
  constructor(message = 'MongoDB unavailable') {
    super(message);
    this.name = 'MongoUnavailableError';
  }
}

function readyState() {
  return mongoose.connection.readyState;
}

function explicitlyClosed() {
  return Boolean(
    (mongoose.connection as mongoose.Connection & { _closeCalled?: boolean })
      ._closeCalled,
  );
}

function currentClient() {
  try {
    return mongoose.connection.getClient();
  } catch {
    return null;
  }
}

function markOpenedClient() {
  openedClient = currentClient();
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntilReadyState(
  expected: number,
  timeoutMs: number,
) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (readyState() === expected) return;
    await sleep(25);
  }
  throw new MongoUnavailableError('MongoDB connection timed out');
}

function waitForConnectionEvent(
  events: Array<'close' | 'disconnected'>,
  timeoutMs: number,
) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new MongoUnavailableError('MongoDB connection timed out'));
    }, timeoutMs);

    const onSuccess = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      clearTimeout(timer);
      for (const event of events) {
        mongoose.connection.off(event, onSuccess);
      }
    };

    for (const event of events) {
      mongoose.connection.on(event, onSuccess);
    }
  });
}

async function awaitAttempt(attempt: Promise<typeof mongoose>) {
  try {
    const conn = await attempt;
    // A newer attempt owns the cache. Do not let this result overwrite it.
    if (cached.promise === attempt) {
      cached.conn = conn;
      markOpenedClient();
    }
    return conn;
  } catch (error) {
    // A stale failure must not clear a newer in-flight connection.
    if (cached.promise === attempt) {
      cached.promise = null;
      cached.conn = null;
      openedClient = null;
    }
    throw error;
  }
}

function startConnect() {
  const attempt = mongoose.connect(MONGODB_URI, CONNECT_OPTIONS).then((m) => m);
  cached.promise = attempt;
  cached.conn = null;
  return attempt;
}

/**
 * One shared connection per serverless instance.
 * readyState: 0 disconnected, 1 connected, 2 connecting, 3 disconnecting.
 * A network drop is left to the MongoDB driver. An explicit disconnect()
 * closes the client, so the next request opens the same default connection again.
 */
async function connectToDatabase() {
  if (readyState() === 1) {
    cached.conn = mongoose;
    markOpenedClient();
    return mongoose;
  }

  if (readyState() === 2) {
    const attempt = cached.promise ?? startConnect();
    return awaitAttempt(attempt);
  }

  if (readyState() === 3) {
    await waitForConnectionEvent(
      ['close', 'disconnected'],
      MONGO_SERVER_SELECTION_TIMEOUT_MS,
    );
    if (readyState() === 1) {
      cached.conn = mongoose;
      return mongoose;
    }
  }

  // Join the in-flight first connection before readyState becomes "connecting".
  // A resolved promise from an earlier successful connect must not skip driver recovery.
  if (
    cached.promise &&
    !cached.conn &&
    !explicitlyClosed() &&
    (readyState() === 0 || readyState() === 2)
  ) {
    return awaitAttempt(cached.promise);
  }

  // Network outage after this client opened successfully: wait for driver reconnect.
  // A failed reconnect leaves a different or never-opened client, so the next
  // call must run mongoose.connect() again instead of waiting on that client.
  if (
    openedClient &&
    currentClient() === openedClient &&
    !explicitlyClosed()
  ) {
    await waitUntilReadyState(1, MONGO_SERVER_SELECTION_TIMEOUT_MS);
    cached.conn = mongoose;
    markOpenedClient();
    return mongoose;
  }

  const attempt = startConnect();
  return awaitAttempt(attempt);
}

export function getMongoConnectionCache() {
  return cached;
}

export default connectToDatabase;
