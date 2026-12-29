import mongoose from 'mongoose';
import connectToDatabase, { MongoUnavailableError } from '@/lib/mongodb';
import { findCollectionWithAbort } from '@/lib/mongo-abort';
import Review from '@/models/Review';
import { formatReviewDateUTC, type ApprovedReview } from '@/lib/review-date';

export type { ApprovedReview };
export { formatReviewDateUTC };
export const REVIEW_READ_BUDGET_MS = 7_000;

type Key = { _id: mongoose.Types.ObjectId; createdAt?: Date | string | null };
type Options = { admin: boolean; limit: number; reverse: boolean; cursor?: Key };
const objectId = /^[a-f0-9]{24}$/;

export function encodeReviewCursor(row: Key, admin: boolean, reverse = false) {
  const value = row.createdAt;
  const type = value instanceof Date ? 'date' : value == null ? 'none' : 'string';
  return Buffer.from(JSON.stringify([admin, reverse, type, value ?? null, String(row._id)])).toString('base64url');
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
  if (!/^[A-Za-z0-9_-]{1,2048}$/.test(token)) return null;
  try {
    const [, , kind, rawDate, id] = JSON.parse(Buffer.from(token, 'base64url').toString());
    if (typeof id !== 'string' || !objectId.test(id)) return null;
    if (kind === 'none' ? rawDate !== null : typeof rawDate !== 'string') return null;
    const createdAt = kind === 'date' ? new Date(rawDate) : rawDate;
    const cursor = { createdAt, _id: new mongoose.Types.ObjectId(id) };
    // Canonical round trip also checks scope, tuple length, type and ISO date.
    if (encodeReviewCursor(cursor, admin, reverse) !== token) return null;
    return { ...options, cursor };
  } catch {
    return null;
  }
}

// Range operators compare within one BSON type. Include subsequent types
// explicitly to match the native Date > string > null/missing sort.
export function reviewFilter(admin: boolean, cursor?: Key, reverse = false) {
  const base = admin ? {} : { isApproved: true };
  if (!cursor) return base;
  const value = cursor.createdAt ?? null;
  const op = reverse ? '$gt' : '$lt';
  const ranges: Record<string, unknown>[] = [
    { createdAt: value, _id: { [op]: cursor._id } },
  ];
  if (value !== null) ranges.push({ createdAt: { [op]: value } });
  if (reverse) {
    if (value === null) ranges.push({ createdAt: { $type: 'string' } });
    if (!(value instanceof Date)) ranges.push({ createdAt: { $type: 'date' } });
  } else {
    if (value instanceof Date) ranges.push({ createdAt: { $type: 'string' } });
    if (value !== null) ranges.push({ createdAt: null });
  }
  return { ...base, $or: ranges };
}

export async function readReviewPage({ admin, limit, cursor, reverse }: Options, id?: string) {
  const deadline = Date.now() + REVIEW_READ_BUDGET_MS;
  await connectToDatabase();
  const timeoutMs = deadline - Date.now();
  if (timeoutMs <= 0) throw new MongoUnavailableError('MongoDB read timed out');
  const order = reverse ? 1 : -1;
  const rows = await findCollectionWithAbort(
    Review.collection.name,
    id && admin ? { _id: new mongoose.Types.ObjectId(id) } : reviewFilter(admin, cursor, reverse),
    {
      timeoutMs,
      projection: { name: 1, text: 1, source: 1, createdAt: 1, ...(admin ? { isApproved: 1 as const } : {}) },
      sort: { createdAt: order, _id: order },
      limit: id ? 1 : limit + 1,
    },
  );
  const more = rows.length > limit;
  if (more) rows.pop();
  return {
    rows,
    nextCursor: more ? encodeReviewCursor(rows[limit - 1], admin, reverse) : null,
  };
}

export async function getApprovedReviews(options = reviewOptions(undefined, false)!) {
  const { rows, nextCursor } = await readReviewPage({ ...options, admin: false });
  const reviews: ApprovedReview[] = rows.map((row) => {
    const createdAt = row.createdAt instanceof Date
      ? row.createdAt.toISOString() : String(row.createdAt ?? '');
    return {
      _id: String(row._id), name: String(row.name ?? ''), text: String(row.text ?? ''),
      createdAt, formattedDate: formatReviewDateUTC(createdAt),
      source: row.source ? String(row.source) : undefined,
    };
  });
  return { reviews, nextCursor };
}

export function reviewHeaders(nextCursor: string | null) {
  return { 'Cache-Control': 'no-store', ...(nextCursor ? { 'X-Next-Cursor': nextCursor } : {}) };
}
