import mongoose from 'mongoose';
import connectToDatabase, { MongoUnavailableError } from '@/lib/mongodb';
import { findCollectionWithAbort, remainingBudget } from '@/lib/mongo-abort';
import Review from '@/models/Review';
import { formatReviewDateUTC, publicReviewDates, type ApprovedReview } from '@/lib/review-date';
import {
  decodeReviewCursorValue,
  encodeReviewCursorValue,
  nextReviewPhase,
  reviewCursorFromRow,
  reviewPhaseFilter,
  startReviewPhase,
  type ReviewCreatedAtPhase,
  type ReviewCursorPayload,
} from '@/lib/review-pagination';

export type { ApprovedReview };
export { formatReviewDateUTC };
export const REVIEW_READ_BUDGET_MS = 7_000;

type Options = { admin: boolean; limit: number; reverse: boolean; cursor?: ReviewCursorPayload };
const objectId = /^[a-f0-9]{24}$/;
const PHASES = new Set<ReviewCreatedAtPhase>([
  'regex', 'timestamp', 'date', 'bool', 'objectId', 'binData', 'object',
  'string', 'numeric', 'array', 'undated',
]);

export function encodeReviewCursor(
  row: { _id: mongoose.Types.ObjectId; createdAt?: unknown },
  admin: boolean,
  reverse = false,
) {
  const { phase, value, _id } = reviewCursorFromRow(row);
  const payload = encodeReviewCursorValue(phase, value);
  return Buffer.from(
    JSON.stringify([admin, reverse, phase, payload, String(_id)]),
  ).toString('base64url');
}

function decodeReviewCursorToken(
  token: string,
  admin: boolean,
  reverse: boolean,
): ReviewCursorPayload | null {
  if (!/^[A-Za-z0-9_-]{1,4096}$/.test(token)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(token, 'base64url').toString()) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 5) return null;
    const [a, r, phase, rawValue, id] = parsed;
    if (a !== admin || r !== reverse) return null;
    if (typeof phase !== 'string' || !PHASES.has(phase as ReviewCreatedAtPhase)) return null;
    if (typeof id !== 'string' || !objectId.test(id)) return null;
    const value = decodeReviewCursorValue(phase as ReviewCreatedAtPhase, rawValue);
    if (value === undefined) return null;
    const cursor: ReviewCursorPayload = {
      phase: phase as ReviewCreatedAtPhase,
      value,
      _id: new mongoose.Types.ObjectId(id),
    };
    if (encodeReviewCursor({ _id: cursor._id, createdAt: cursorValueForRow(cursor) }, admin, reverse) !== token) {
      return null;
    }
    return cursor;
  } catch {
    return null;
  }
}

function cursorValueForRow(cursor: ReviewCursorPayload): unknown {
  if (cursor.phase === 'undated') return undefined;
  return cursor.value;
}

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
  const cursor = decodeReviewCursorToken(token, admin, reverse);
  if (!cursor) return null;
  return { ...options, cursor };
}

export async function readReviewPage({ admin, limit, cursor, reverse }: Options, id?: string) {
  const deadline = Date.now() + REVIEW_READ_BUDGET_MS;
  await connectToDatabase();
  const order = reverse ? 1 : -1;
  const sort = { createdAt: order, _id: order } as const;
  const base = admin ? {} : { isApproved: true };
  const rows: Record<string, unknown>[] = [];

  if (id && admin) {
    const timeoutMs = remainingBudget(deadline);
    if (timeoutMs <= 0) throw new MongoUnavailableError('MongoDB read timed out');
    const one = await findCollectionWithAbort(
      Review.collection.name,
      { _id: new mongoose.Types.ObjectId(id) },
      {
        timeoutMs,
        projection: { name: 1, text: 1, source: 1, createdAt: 1, isApproved: 1 },
        limit: 1,
      },
    );
    rows.push(...one);
  } else {
    let phase = startReviewPhase(cursor ?? null, reverse);
    let phaseCursor = cursor ?? null;
    while (phase && rows.length < limit + 1) {
      const timeoutMs = remainingBudget(deadline);
      if (timeoutMs <= 0) throw new MongoUnavailableError('MongoDB read timed out');
      const batch = await findCollectionWithAbort(
        Review.collection.name,
        { $and: [base, reviewPhaseFilter(phase, phaseCursor, reverse)] },
        {
          timeoutMs,
          projection: {
            name: 1,
            text: 1,
            source: 1,
            createdAt: 1,
            ...(admin ? { isApproved: 1 as const } : {}),
          },
          sort,
          limit: limit + 1 - rows.length,
        },
      );
      rows.push(...(batch as Record<string, unknown>[]));
      phase = nextReviewPhase(phase, reverse);
      phaseCursor = null;
    }
  }

  const more = rows.length > limit;
  if (more) rows.pop();
  const last = rows[limit - 1];
  return {
    rows,
    nextCursor: more && last ? encodeReviewCursor(
      { _id: last._id as mongoose.Types.ObjectId, createdAt: last.createdAt },
      admin,
      reverse,
    ) : null,
  };
}

export async function getApprovedReviews(options: Options = reviewOptions(undefined, false)!) {
  const { rows, nextCursor } = await readReviewPage({ ...options, admin: false });
  const reviews: ApprovedReview[] = rows.map((row) => {
    const dates = publicReviewDates(row.createdAt);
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