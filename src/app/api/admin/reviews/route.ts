import { NextResponse } from 'next/server';
import connectToDatabase from '@/lib/mongodb';
import {
  isReviewCursorAnchorMissing,
  readReviewPage,
  reviewHeaders,
  reviewOptions,
} from '@/lib/reviews';
import { serializeReviewForAdmin } from '@/lib/crm-serialize';
import {
  isMongoUnavailableError,
  MONGO_UNAVAILABLE_MESSAGE,
} from '@/lib/mongo-unavailable';
import Review from '@/models/Review';
import { errorResponse } from '@/lib/api-helpers';
import {
  objectIdSchema,
  patchReviewSchema,
} from '@/lib/validation';

export function GET(): Promise<Response>;
export function GET(req: Request): Promise<Response>;
export async function GET(req?: Request) {
  const options = reviewOptions(req, true);
  if (!options) return errorResponse('Некоректна сторінка', 400);
  try {
    const params = new URLSearchParams(req && new URL(req.url).search);
    const id = params.get('id');
    if (id !== null && (!objectIdSchema.safeParse(id).success || params.size !== 1)) {
      return errorResponse('Некоректний ID', 400);
    }
    const { rows, nextCursor } = await readReviewPage(options, id ?? undefined);
    const reviews = rows.map(serializeReviewForAdmin);
    if (id && !reviews.length) return errorResponse('Відгук не знайдено', 404);
    return NextResponse.json(id ? { review: reviews[0] } : reviews, { headers: reviewHeaders(nextCursor) });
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

export async function PATCH(req: Request) {
  try {
    await connectToDatabase();
    const body = await req.json();
    const parsed = patchReviewSchema.safeParse(body);
    if (!parsed.success) {
      return errorResponse('Невірні дані', 400);
    }

    const { id, isApproved } = parsed.data;
    const updatedReview = await Review.findByIdAndUpdate(
      id,
      { isApproved },
      { new: true },
    );

    if (!updatedReview) return errorResponse('Відгук не знайдено', 404);
    return NextResponse.json(
      serializeReviewForAdmin(updatedReview.toObject() as Record<string, unknown>),
    );
  } catch (e) {
    return errorResponse('Помилка оновлення', 500, e);
  }
}

export async function DELETE(req: Request) {
  try {
    await connectToDatabase();
    const { searchParams } = new URL(req.url);
    const idResult = objectIdSchema.safeParse(searchParams.get('id'));
    if (!idResult.success) {
      return errorResponse('ID обов’язковий', 400);
    }

    const deleted = await Review.findByIdAndDelete(idResult.data);
    if (!deleted) return errorResponse('Відгук не знайдено', 404);

    return NextResponse.json({ message: 'Видалено', deletedId: String(deleted._id) });
  } catch (e) {
    return errorResponse('Помилка видалення', 500, e);
  }
}
