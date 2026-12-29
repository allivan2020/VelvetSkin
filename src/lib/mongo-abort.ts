import mongoose from 'mongoose';
import connectToDatabase, { MongoUnavailableError } from '@/lib/mongodb';

export const HEALTH_BUDGET_MS = 7_000;
export const LEAD_READ_BUDGET_MS = 7_000;
export const CRM_READ_BUDGET_MS = 7_000;

export async function withMongoAbort<T>(
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const budget = Math.max(1, timeoutMs);
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new MongoUnavailableError('MongoDB operation timed out'));
  }, budget);

  try {
    return await run(controller.signal);
  } catch (error) {
    if (controller.signal.aborted) {
      throw controller.signal.reason instanceof Error
        ? controller.signal.reason
        : new MongoUnavailableError('MongoDB operation timed out');
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function remainingBudget(deadline: number) {
  return deadline - Date.now();
}

/** Driver runtime accepts AbortSignal on writes; some option types omit it. */
export function abortOptions<T extends Record<string, unknown>>(
  options: T,
  signal: AbortSignal,
): T & { signal: AbortSignal } {
  return { ...options, signal };
}

export async function mongoIsReachable(timeoutMs = 2_000): Promise<boolean> {
  try {
    await connectToDatabase();
    const db = mongoose.connection.db;
    if (!db) return false;
    await withMongoAbort(timeoutMs, (signal) =>
      db.command({ ping: 1 }, { signal }),
    );
    return true;
  } catch {
    return false;
  }
}

export type FindCollectionBsonOptions = {
  promoteLongs?: boolean;
  promoteValues?: boolean;
  promoteBuffers?: boolean;
  bsonRegExp?: boolean;
};

export async function findCollectionWithAbort(
  collectionName: string,
  filter: Record<string, unknown>,
  options: {
    timeoutMs?: number;
    sort?: Record<string, 1 | -1>;
    projection?: Record<string, 0 | 1>;
    limit?: number;
    bson?: FindCollectionBsonOptions;
  } = {},
) {
  const budget = Math.max(1, options.timeoutMs ?? CRM_READ_BUDGET_MS);
  return withMongoAbort(budget, (signal) => {
    let cursor = mongoose.connection.collection(collectionName).find(filter, {
      signal,
      maxTimeMS: budget,
      ...(options.projection ? { projection: options.projection } : {}),
      ...(options.bson ?? {}),
    });
    if (options.sort) cursor = cursor.sort(options.sort);
    if (options.limit) cursor = cursor.limit(options.limit);
    return cursor.toArray();
  });
}

export async function countCollectionWithAbort(
  collectionName: string,
  filter: Record<string, unknown> = {},
  timeoutMs = CRM_READ_BUDGET_MS,
) {
  const budget = Math.max(1, timeoutMs);
  return withMongoAbort(budget, (signal) =>
    mongoose.connection.collection(collectionName).countDocuments(filter, {
      signal,
      maxTimeMS: budget,
    }),
  );
}

export async function aggregateCollectionWithAbort(
  collectionName: string,
  pipeline: Record<string, unknown>[],
  timeoutMs = CRM_READ_BUDGET_MS,
  bson: FindCollectionBsonOptions = {},
) {
  const budget = Math.max(1, timeoutMs);
  return withMongoAbort(budget, (signal) =>
    mongoose.connection
      .collection(collectionName)
      .aggregate(pipeline, { signal, maxTimeMS: budget, ...bson })
      .toArray(),
  );
}

export async function listIndexesWithAbort(
  collectionName: string,
  timeoutMs = CRM_READ_BUDGET_MS,
): Promise<Record<string, unknown>[]> {
  const budget = Math.max(1, timeoutMs);
  return withMongoAbort(budget, async (signal) => {
    const db = mongoose.connection.db;
    if (!db) throw new MongoUnavailableError();
    const result = await db.command({ listIndexes: collectionName, maxTimeMS: budget }, { signal });
    return (result.cursor?.firstBatch ?? []) as Record<string, unknown>[];
  });
}
