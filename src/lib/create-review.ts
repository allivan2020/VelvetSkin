import mongoose from 'mongoose';
import { NextResponse } from 'next/server';
import connectToDatabase from '@/lib/mongodb';
import { mongoIsReachable } from '@/lib/mongo-abort';
import { isMongoUnavailableError } from '@/lib/mongo-unavailable';
import Review from '@/models/Review';
import {
  errorResponse,
  escapeHtml,
  getClientIp,
  notifyTelegram,
  rateLimit,
  verifyTurnstile,
} from '@/lib/api-helpers';
import { createReviewSchema } from '@/lib/validation';
import {
  assertReviewClaimOwnership,
  claimReviewIdempotencyKey,
  completeReviewIdempotencyKey,
  findCompletedReviewByKey,
  hashReviewPayload,
  isPendingReviewClaimStale,
  isValidReviewIdempotencyKey,
  LostReviewOwnershipError,
  releasePendingReviewClaim,
  provenReviewPayloadMatch,
  takeOverStaleReviewClaim,
  waitForCompletedReview,
} from '@/lib/review-idempotency';

export const createReviewTestHooks: {
  afterSave?: () => void | Promise<void>;
} = {};

function replayResponse(reviewId: unknown) {
  return NextResponse.json({ success: true, id: reviewId, replayed: true });
}

function conflictResponse() {
  return NextResponse.json(
    {
      error: 'Цей ключ відгуку вже використано з іншими даними.',
      code: 'REVIEW_CONFLICT',
    },
    { status: 409 },
  );
}

function inProgressResponse() {
  return NextResponse.json(
    {
      error: 'Відгук ще зберігається. Спробуйте ще раз.',
      code: 'REVIEW_IN_PROGRESS',
    },
    { status: 409 },
  );
}

async function notifySavedReview(review: {
  _id: unknown;
  name: string;
  text: string;
  source: string;
}) {
  const message = [
    `<b>💬 Новий відгук!</b>`,
    ``,
    `<b>👤 Від:</b> ${escapeHtml(review.name)}`,
    `<b>📱 Джерело:</b> ${escapeHtml(review.source)}`,
    `<b>📝 Текст:</b> ${escapeHtml(review.text)}`,
    ``,
    `<i>⏳ Відгук очікує на модерацію.</i>`,
  ].join('\n');

  try {
    const tg = await notifyTelegram(message, { channel: 'review' });
    if (!tg.ok) {
      console.error(
        `[Telegram] Review ${String(review._id)} saved but notify failed:`,
        tg.reason,
      );
    }
  } catch (error) {
    console.error(
      'Review delivery crashed after save:',
      error instanceof Error ? error.name : 'error',
    );
  }
}

async function settleExistingKey(
  key: string,
  payloadHash: string,
  wait: boolean,
  waitState?: { waited: boolean },
) {
  const existing = await findCompletedReviewByKey(key);
  if (!existing) return null;

  if (existing.reviewId && existing.status === 'completed') {
    if (provenReviewPayloadMatch(existing.payloadHash, payloadHash)) {
      return replayResponse(existing.reviewId);
    }
    return conflictResponse();
  }

  if (existing.payloadHash && existing.payloadHash !== payloadHash) {
    return conflictResponse();
  }

  if (!wait || isPendingReviewClaimStale(existing) || waitState?.waited) {
    return null;
  }

  if (waitState) waitState.waited = true;
  const waited = await waitForCompletedReview(key);
  if (waited?.reviewId && waited.status === 'completed') {
    if (provenReviewPayloadMatch(waited.payloadHash, payloadHash)) {
      return replayResponse(waited.reviewId);
    }
    return conflictResponse();
  }
  if (waited?.payloadHash && waited.payloadHash !== payloadHash) {
    return conflictResponse();
  }

  return null;
}

function replayCompletedResult(
  recovered: {
    reviewId?: unknown;
    status?: string;
    payloadHash?: string;
  } | null,
  payloadHash: string,
) {
  if (!recovered?.reviewId || recovered.status !== 'completed') return null;
  if (!provenReviewPayloadMatch(recovered.payloadHash, payloadHash)) {
    return conflictResponse();
  }
  return replayResponse(recovered.reviewId);
}

async function recoverOwnedResult(key: string, payloadHash: string) {
  const recovered = await findCompletedReviewByKey(key);
  return replayCompletedResult(recovered, payloadHash) || inProgressResponse();
}

export async function createPublicReview(req: Request) {
  const ip = getClientIp(req);
  const limited = rateLimit(`reviews:${ip}`, 5, 60_000);
  if (!limited.ok) {
    return errorResponse('Забагато запитів. Спробуйте пізніше.', 429);
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return errorResponse('Невірні дані відгуку', 400);
  }

  const parsed = createReviewSchema.safeParse(body);
  if (!parsed.success) {
    return errorResponse('Невірні дані відгуку', 400);
  }

  const name = parsed.data.name?.trim() || 'Анонім';
  const text = parsed.data.text.trim();
  const { captcha, idempotencyKey } = parsed.data;
  const payloadHash = hashReviewPayload({ name, text });

  await connectToDatabase();

  if (!isValidReviewIdempotencyKey(idempotencyKey)) {
    return errorResponse('Невірні дані відгуку', 400);
  }

  const waitState = { waited: false };
  const settled = await settleExistingKey(
    idempotencyKey,
    payloadHash,
    true,
    waitState,
  );
  if (settled) return settled;

  // A request without a proven completed replay may only proceed with captcha.
  // It must not create, take over, or delete a pending claim.
  if (!captcha) {
    return errorResponse('Капча відсутня', 403);
  }

  let captchaResult: Awaited<ReturnType<typeof verifyTurnstile>>;
  try {
    captchaResult = await verifyTurnstile(captcha);
  } catch (error) {
    console.error(
      'Turnstile verification threw:',
      error instanceof Error ? error.name : 'error',
    );
    captchaResult = { ok: false, error: 'Капча недоступна' };
  }

  if (!captchaResult.ok) {
    return errorResponse(captchaResult.error, 403);
  }

  let claimId: string | null = null;
  const claim = await claimReviewIdempotencyKey(idempotencyKey, payloadHash);
  if (claim.claimed && claim.claimId) {
    claimId = claim.claimId;
  } else {
    const raced = await settleExistingKey(
      idempotencyKey,
      payloadHash,
      true,
      waitState,
    );
    if (raced) return raced;
    const taken = await takeOverStaleReviewClaim(idempotencyKey, payloadHash);
    if (!taken.taken || !taken.claimId) {
      return inProgressResponse();
    }
    claimId = taken.claimId;
  }

  const session = await mongoose.startSession();
  let savedId: string | null = null;
  let savedReview: {
    _id: unknown;
    name: string;
    text: string;
    source: string;
  } | null = null;

  try {
    await session.withTransaction(async () => {
      await assertReviewClaimOwnership(idempotencyKey, claimId!, session);
      const created = await Review.create(
        [
          {
            name,
            text,
            source: 'Сайт',
            isApproved: false,
            idempotencyKey,
          },
        ],
        { session },
      );
      const review = created[0];
      if (!review) {
        throw new Error('review_create_failed');
      }
      await completeReviewIdempotencyKey(
        idempotencyKey,
        claimId!,
        review._id,
        session,
      );
      savedId = String(review._id);
      savedReview = {
        _id: review._id,
        name: review.name,
        text: review.text,
        source: review.source,
      };
    });
  } catch (error) {
    const unreachable =
      isMongoUnavailableError(error) && !(await mongoIsReachable());
    if (!unreachable) {
      const recovered = await findCompletedReviewByKey(idempotencyKey);
      const replay = replayCompletedResult(recovered, payloadHash);
      if (replay) return replay;
      if (error instanceof LostReviewOwnershipError) {
        return inProgressResponse();
      }
      if (claimId) {
        await releasePendingReviewClaim(idempotencyKey, claimId);
      }
    }
    throw error;
  } finally {
    await session.endSession();
  }

  if (!savedId || !savedReview) {
    return recoverOwnedResult(idempotencyKey, payloadHash);
  }

  if (createReviewTestHooks.afterSave) {
    await createReviewTestHooks.afterSave();
  }

  await notifySavedReview(savedReview);
  return NextResponse.json({ success: true, id: savedId }, { status: 201 });
}
