import { NextResponse } from 'next/server';
import connectToDatabase from '@/lib/mongodb';
import Review from '@/models/Review';
import {
  errorResponse,
  escapeHtml,
  getClientIp,
  notifyTelegram,
  rateLimit,
} from '@/lib/api-helpers';
import { getApprovedReviews } from '@/lib/reviews';
import { createReviewSchema } from '@/lib/validation';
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
    const ip = getClientIp(req);
    const limited = rateLimit(`reviews:${ip}`, 5, 60_000);
    if (!limited.ok) {
      return errorResponse('Забагато запитів. Спробуйте пізніше.', 429);
    }

    await connectToDatabase();
    const body = await req.json();
    const parsed = createReviewSchema.safeParse(body);
    if (!parsed.success) {
      return errorResponse('Невірні дані відгуку', 400);
    }

    const { name, text, source } = parsed.data;

    const newReview = await Review.create({
      name: name || 'Анонім',
      text,
      source: source || 'Сайт',
      isApproved: false,
    });

    const message = [
      `<b>💬 Новий відгук!</b>`,
      ``,
      `<b>👤 Від:</b> ${escapeHtml(newReview.name)}`,
      `<b>📱 Джерело:</b> ${escapeHtml(newReview.source)}`,
      `<b>📝 Текст:</b> ${escapeHtml(newReview.text)}`,
      ``,
      `<i>⏳ Відгук очікує на модерацію.</i>`,
    ].join('\n');

    // Must await on Vercel — void fire-and-forget is dropped when the isolate freezes.
    const tg = await notifyTelegram(message, { channel: 'review' });
    if (!tg.ok) {
      console.error(
        `[Telegram] Review ${String(newReview._id)} saved but notify failed:`,
        tg.reason,
      );
    }

    return NextResponse.json(newReview, { status: 201 });
  } catch (e) {
    if (isMongoUnavailableError(e)) {
      return errorResponse(MONGO_UNAVAILABLE_MESSAGE, 503);
    }
    return errorResponse('Помилка створення відгуку', 500, e);
  }
}
