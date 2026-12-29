import { NextResponse } from 'next/server';
import { errorResponse } from '@/lib/api-helpers';
import {
  getApprovedReviews,
  isReviewCursorAnchorMissing,
  reviewHeaders,
  reviewOptions,
} from '@/lib/reviews';
import { createPublicReview } from '@/lib/create-review';
import {
  isMongoUnavailableError,
  MONGO_UNAVAILABLE_MESSAGE,
} from '@/lib/mongo-unavailable';

export const dynamic = 'force-dynamic';

export function GET(): Promise<Response>;
export function GET(req: Request): Promise<Response>;
export async function GET(req?: Request) {
  const options = reviewOptions(req, false);
  if (!options) return errorResponse('Некоректна сторінка', 400);
  try {
    const { reviews, nextCursor } = await getApprovedReviews(options);
    return NextResponse.json(reviews, { headers: reviewHeaders(nextCursor) });
  } catch (e) {
    if (isReviewCursorAnchorMissing(e)) {
      return errorResponse('Некоректна сторінка', 400);
    }
    if (isMongoUnavailableError(e)) {
      return errorResponse(MONGO_UNAVAILABLE_MESSAGE, 503);
    }
    return errorResponse('Помилка завантаження відгуків', 500, e);
  }
}

export async function POST(req: Request) {
  try {
    return await createPublicReview(req);
  } catch (e) {
    if (isMongoUnavailableError(e)) {
      return errorResponse(MONGO_UNAVAILABLE_MESSAGE, 503);
    }
    return errorResponse('Помилка створення відгуку', 500, e);
  }
}
