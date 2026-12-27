import { createHash, randomUUID } from 'crypto';
import mongoose, { type ClientSession } from 'mongoose';
import { LEAD_READ_BUDGET_MS, withMongoAbort } from '@/lib/mongo-abort';
import Review from '@/models/Review';
import ReviewIdempotency from '@/models/ReviewIdempotency';

export const REVIEW_IDEMPOTENCY_KEY_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const PENDING_WAIT_MS = 8_000;
const PENDING_POLL_MS = 50;
export const STALE_PENDING_MS = 20_000;

export type ReviewBusinessPayload = {
  name: string;
  text: string;
};

type ReviewIdempotencyRecord = {
  _id: string;
  payloadHash?: string;
  claimId?: string;
  reviewId?: unknown;
  status?: string;
  updatedAt?: Date | string | null;
};

export class LostReviewOwnershipError extends Error {
  constructor() {
    super('review_idempotency_ownership_lost');
    this.name = 'LostReviewOwnershipError';
  }
}

export function isValidReviewIdempotencyKey(
  value: string | undefined | null,
): boolean {
  return Boolean(value && REVIEW_IDEMPOTENCY_KEY_PATTERN.test(value));
}

export function hashReviewPayload(payload: ReviewBusinessPayload): string {
  const normalized = {
    name: payload.name.trim(),
    text: payload.text.trim(),
  };
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function provenReviewPayloadMatch(
  storedHash: string | undefined,
  expectedHash: string,
): boolean {
  return Boolean(storedHash) && storedHash === expectedHash;
}

export async function findCompletedReviewByKey(key: string) {
  const record = await withMongoAbort(LEAD_READ_BUDGET_MS, (signal) =>
    mongoose.connection
      .collection<ReviewIdempotencyRecord>(ReviewIdempotency.collection.name)
      .findOne({ _id: key }, { signal, maxTimeMS: LEAD_READ_BUDGET_MS }),
  );
  if (
    record?.reviewId &&
    record.status === 'completed' &&
    typeof record.payloadHash === 'string' &&
    record.payloadHash
  ) {
    return record;
  }

  const review = await withMongoAbort(LEAD_READ_BUDGET_MS, (signal) =>
    mongoose.connection.collection(Review.collection.name).findOne(
      { idempotencyKey: key },
      {
        signal,
        maxTimeMS: LEAD_READ_BUDGET_MS,
        projection: { _id: 1, name: 1, text: 1 },
      },
    ),
  );
  if (!review) return record;

  const existingHash =
    typeof record?.payloadHash === 'string' && record.payloadHash
      ? record.payloadHash
      : '';
  const restoredHash =
    !existingHash &&
    typeof review.name === 'string' &&
    typeof review.text === 'string'
      ? hashReviewPayload({ name: review.name, text: review.text })
      : '';
  const payloadHash = existingHash || restoredHash;

  if (!payloadHash) {
    return {
      _id: key,
      reviewId: review._id,
      status: 'completed' as const,
      payloadHash: '',
    };
  }

  await ReviewIdempotency.updateOne(
    { _id: key },
    {
      $set: {
        reviewId: review._id,
        status: 'completed',
        payloadHash,
      },
      $setOnInsert: {
        claimId: randomUUID(),
      },
    },
    { upsert: true },
  );
  const completed = await withMongoAbort(LEAD_READ_BUDGET_MS, (signal) =>
    mongoose.connection
      .collection<ReviewIdempotencyRecord>(ReviewIdempotency.collection.name)
      .findOne({ _id: key }, { signal, maxTimeMS: LEAD_READ_BUDGET_MS }),
  );
  if (
    completed?.status === 'completed' &&
    completed.reviewId &&
    completed.payloadHash
  ) {
    return completed;
  }
  return {
    _id: key,
    reviewId: review._id,
    status: 'completed' as const,
    payloadHash,
  };
}

export function isPendingReviewClaimStale(record: {
  status?: string;
  reviewId?: unknown;
  updatedAt?: Date | string | null;
} | null) {
  if (!record || record.status !== 'pending' || record.reviewId) return false;
  if (!record.updatedAt) return false;
  return Date.now() - new Date(record.updatedAt).getTime() >= STALE_PENDING_MS;
}

export async function waitForCompletedReview(key: string) {
  const deadline = Date.now() + PENDING_WAIT_MS;
  while (Date.now() < deadline) {
    const record = await findCompletedReviewByKey(key);
    if (record?.reviewId && record.status === 'completed') return record;
    await sleep(PENDING_POLL_MS);
  }
  return findCompletedReviewByKey(key);
}

export async function claimReviewIdempotencyKey(
  key: string,
  payloadHash: string,
) {
  const claimId = randomUUID();
  try {
    await ReviewIdempotency.create({
      _id: key,
      payloadHash,
      claimId,
      status: 'pending',
      reviewId: null,
    });
    return { claimed: true as const, claimId };
  } catch (error) {
    const code = (error as { code?: number }).code;
    if (code !== 11000) throw error;
    return { claimed: false as const, claimId: null };
  }
}

export async function takeOverStaleReviewClaim(
  key: string,
  payloadHash: string,
) {
  const staleBefore = new Date(Date.now() - STALE_PENDING_MS);
  const claimId = randomUUID();
  const taken = await ReviewIdempotency.findOneAndUpdate(
    {
      _id: key,
      payloadHash,
      status: 'pending',
      reviewId: null,
      updatedAt: { $lte: staleBefore },
    },
    { $set: { claimId, updatedAt: new Date() } },
    { returnDocument: 'after' },
  ).lean();
  if (!taken || taken.claimId !== claimId) {
    return { taken: false as const, claimId: null };
  }
  return { taken: true as const, claimId };
}

export async function releasePendingReviewClaim(key: string, claimId: string) {
  await ReviewIdempotency.deleteOne({
    _id: key,
    claimId,
    status: 'pending',
    reviewId: null,
  });
}

export async function assertReviewClaimOwnership(
  key: string,
  claimId: string,
  session: ClientSession,
) {
  const owned = await ReviewIdempotency.findOneAndUpdate(
    {
      _id: key,
      claimId,
      status: 'pending',
      reviewId: null,
    },
    { $set: { updatedAt: new Date() } },
    { session, returnDocument: 'after' },
  ).lean();
  if (!owned) {
    throw new LostReviewOwnershipError();
  }
  return owned;
}

export async function completeReviewIdempotencyKey(
  key: string,
  claimId: string,
  reviewId: unknown,
  session: ClientSession,
) {
  const completed = await ReviewIdempotency.updateOne(
    {
      _id: key,
      claimId,
      status: 'pending',
      reviewId: null,
    },
    {
      $set: {
        reviewId,
        status: 'completed',
      },
    },
    { session },
  );
  if (completed.modifiedCount !== 1) {
    throw new LostReviewOwnershipError();
  }
}
