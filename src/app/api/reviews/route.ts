import { NextResponse } from 'next/server';
import { errorResponse } from '@/lib/api-helpers';
import { getApprovedReviews } from '@/lib/reviews';
import { createPublicReview } from '@/lib/create-review';
import {
  isMongoUnavailableError,
  MONGO_UNAVAILABLE_MESSAGE,
} from '@/lib/mongo-unavailable';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const reviews = await getApprovedReviews();
    return NextResponse.json(reviews, {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (e) {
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
