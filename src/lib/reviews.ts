import mongoose from 'mongoose';
import connectToDatabase, { MongoUnavailableError } from '@/lib/mongodb';
import {
  aggregateCollectionWithAbort,
  findCollectionWithAbort,
  listIndexesWithAbort,
  remainingBudget,
} from '@/lib/mongo-abort';
import { isMongoUnavailableError } from '@/lib/mongo-unavailable';
import Review from '@/models/Review';
import { reviewCursorBsonOptions } from '@/lib/review-cursor-crypto';
import { ReviewCursorAnchorMissingError } from '@/lib/review-cursor-errors';
import { decodeReviewCursor, encodeReviewCursor } from '@/lib/review-cursor';
import { formatReviewDateUTC, reviewDisplayDates, type ApprovedReview } from '@/lib/review-date';
import {
  arrayPhaseFilter,
  boundsArrayLookup,
  reverseScanPipeline,
  scalarStreamFilter,
  type ReviewCursorKey,
} from '@/lib/review-query';

export type { ApprovedReview };
export { formatReviewDateUTC };
export const REVIEW_READ_BUDGET_MS = 7_000;

type Options = { admin: boolean; limit: number; reverse: boolean; cursor?: ReviewCursorKey };

export function reviewOptions(req: Request | undefined, admin: boolean): Options | null {
  const params = new URLSearchParams(req && new URL(req.url).search);
  for (const key of ['limit', 'cursor', 'reverse']) {
    if (params.getAll(key).length > 1) return null;
  }
  const raw = params.get('limit') ?? (admin ? '30' : '10');
  if (!/^[1-9]\d{0,2}$/.test(raw) || Number(raw) > (admin ? 100 : 10)) return null;
  if (params.has('reverse') && (admin || params.get('reverse') !== '1')) return null;
  const reverse = params.has('reverse');
  const options = { admin, reverse, limit: Number(raw) };
  const token = params.get('cursor');
  if (token === null) return options;
  if (!/^[A-Za-z0-9_.-]{1,8192}$/.test(token)) return null;
  const cursor = decodeReviewCursor(token, admin, reverse);
  if (!cursor) return null;
  return { ...options, cursor };
}

type FetchOpts = {
  deadline: number;
  base: Record<string, unknown>;
  reverse: boolean;
  projection: Record<string, 0 | 1>;
};

const reviewBson = { bson: reviewCursorBsonOptions };

async function resolveAnchorCursor(
  opts: FetchOpts,
  anchor: { kind: 'anchor'; _id: mongoose.Types.ObjectId },
): Promise<ReviewCursorKey> {
  const timeoutMs = remainingBudget(opts.deadline);
  if (timeoutMs <= 0) throw new MongoUnavailableError('MongoDB read timed out');
  const rows = await findCollectionWithAbort(
    Review.collection.name,
    { _id: anchor._id },
    {
      timeoutMs,
      projection: { createdAt: 1 },
      limit: 1,
      ...reviewBson,
    },
  );
  if (!rows[0]) throw new ReviewCursorAnchorMissingError();
  const createdAt = (rows[0] as Record<string, unknown>).createdAt;
  if (Array.isArray(createdAt)) return { kind: 'array', _id: anchor._id };
  return { kind: 'opaque', createdAt, _id: anchor._id };
}

async function normalizeCursor(
  opts: FetchOpts,
  cursor: ReviewCursorKey | undefined,
): Promise<ReviewCursorKey | null> {
  if (!cursor) return null;
  if (cursor.kind === 'anchor') return resolveAnchorCursor(opts, cursor);
  return cursor;
}

async function fetchScalar(
  opts: FetchOpts,
  cursor: ReviewCursorKey | null,
  limit: number,
): Promise<Record<string, unknown>[]> {
  const timeoutMs = remainingBudget(opts.deadline);
  if (timeoutMs <= 0) throw new MongoUnavailableError('MongoDB read timed out');
  const order = opts.reverse ? 1 : -1;
  return (await findCollectionWithAbort(
    Review.collection.name,
    scalarStreamFilter(opts.base, cursor, opts.reverse),
    {
      timeoutMs,
      projection: opts.projection,
      sort: { createdAt: order, _id: order },
      limit,
      ...reviewBson,
    },
  )) as Record<string, unknown>[];
}

async function fetchArrays(
  opts: FetchOpts,
  cursor: ReviewCursorKey | null,
  limit: number,
): Promise<Record<string, unknown>[]> {
  if (limit <= 0) return [];
  const timeoutMs = remainingBudget(opts.deadline);
  if (timeoutMs <= 0) throw new MongoUnavailableError('MongoDB read timed out');
  const order = opts.reverse ? 1 : -1;
  const arrayCursor = cursor?.kind === 'array' ? cursor : null;
  return (await findCollectionWithAbort(
    Review.collection.name,
    arrayPhaseFilter(opts.base, arrayCursor, opts.reverse),
    {
      timeoutMs,
      projection: opts.projection,
      sort: { _id: order },
      limit,
      ...reviewBson,
    },
  )) as Record<string, unknown>[];
}

async function hasArrayLookupIndex(opts: FetchOpts): Promise<boolean> {
  const timeoutMs = remainingBudget(opts.deadline);
  if (timeoutMs <= 0) throw new MongoUnavailableError('MongoDB read timed out');
  try {
    const indexes = await listIndexesWithAbort(Review.collection.name, timeoutMs);
    return indexes.some(boundsArrayLookup);
  } catch (error) {
    // Both read strategies return the same order; only their cost differs.
    if (isMongoUnavailableError(error)) throw error;
    return true;
  }
}

/** Reverse mirrors forward: arrays come first, then scalars. */
async function fetchReverse(
  opts: FetchOpts,
  cursor: ReviewCursorKey | null,
  need: number,
): Promise<Record<string, unknown>[]> {
  if (cursor && cursor.kind !== 'array') return fetchScalar(opts, cursor, need);

  if (!(await hasArrayLookupIndex(opts))) {
    const timeoutMs = remainingBudget(opts.deadline);
    if (timeoutMs <= 0) throw new MongoUnavailableError('MongoDB read timed out');
    return (await aggregateCollectionWithAbort(
      Review.collection.name,
      reverseScanPipeline(opts.base, cursor?._id ?? null, need, opts.projection),
      timeoutMs,
      reviewCursorBsonOptions,
    )) as Record<string, unknown>[];
  }

  const [arrays, scalars] = await Promise.all([
    fetchArrays(opts, cursor, need),
    fetchScalar(opts, null, need),
  ]);
  return [...arrays, ...scalars].slice(0, need);
}

export async function readReviewPage({ admin, limit, cursor, reverse }: Options, id?: string) {
  const deadline = Date.now() + REVIEW_READ_BUDGET_MS;
  await connectToDatabase();
  const base = admin ? {} : { isApproved: true };
  const projection = {
    name: 1 as const,
    text: 1 as const,
    source: 1 as const,
    createdAt: 1 as const,
    ...(admin ? { isApproved: 1 as const } : {}),
  };
  const opts: FetchOpts = { deadline, base, reverse, projection };
  const rows: Record<string, unknown>[] = [];

  if (id && admin) {
    const timeoutMs = remainingBudget(deadline);
    if (timeoutMs <= 0) throw new MongoUnavailableError('MongoDB read timed out');
    const one = await findCollectionWithAbort(
      Review.collection.name,
      { _id: new mongoose.Types.ObjectId(id) },
      { timeoutMs, projection, limit: 1, ...reviewBson },
    );
    rows.push(...one);
  } else {
    const resolved = await normalizeCursor(opts, cursor);
    const need = limit + 1;
    if (reverse) {
      rows.push(...(await fetchReverse(opts, resolved, need)));
    } else {
      if (resolved?.kind !== 'array') {
        const batch = await fetchScalar(opts, resolved, need);
        rows.push(...batch);
      }
      if (rows.length < need) {
        const arrayCursor = resolved?.kind === 'array' ? resolved : null;
        const batch = await fetchArrays(opts, arrayCursor, need - rows.length);
        rows.push(...batch);
      }
    }
  }

  const more = rows.length > limit;
  if (more) rows.pop();
  const last = rows[limit - 1];
  const nextCursor =
    more && last
      ? encodeReviewCursor(
          { _id: last._id as mongoose.Types.ObjectId, createdAt: last.createdAt },
          admin,
          reverse,
        )
      : null;
  return { rows, nextCursor };
}

export async function getApprovedReviews(options: Options = reviewOptions(undefined, false)!) {
  const { rows, nextCursor } = await readReviewPage({ ...options, admin: false });
  const reviews: ApprovedReview[] = rows.map((row) => {
    const dates = reviewDisplayDates(row.createdAt);
    return {
      _id: String(row._id),
      name: String(row.name ?? ''),
      text: String(row.text ?? ''),
      createdAt: dates.createdAt,
      formattedDate: dates.formattedDate,
      source: row.source ? String(row.source) : undefined,
    };
  });
  return { reviews, nextCursor };
}

export function reviewHeaders(nextCursor: string | null) {
  return { 'Cache-Control': 'no-store', ...(nextCursor ? { 'X-Next-Cursor': nextCursor } : {}) };
}

export function isReviewCursorAnchorMissing(error: unknown): boolean {
  return error instanceof ReviewCursorAnchorMissingError;
}