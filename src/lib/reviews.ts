import mongoose from 'mongoose';
import connectToDatabase, { MongoUnavailableError } from '@/lib/mongodb';
import Review from '@/models/Review';
import {
  formatReviewDateUTC,
  type ApprovedReview,
} from '@/lib/review-date';

export type { ApprovedReview };
export { formatReviewDateUTC };

/** Whole public review read, including connect, stays inside this budget. */
export const REVIEW_READ_BUDGET_MS = 7_000;

function mapApprovedReview(review: {
  _id: unknown;
  name: string;
  text: string;
  createdAt?: Date | string;
  source?: string;
}): ApprovedReview {
  const createdAt =
    review.createdAt instanceof Date
      ? review.createdAt.toISOString()
      : String(review.createdAt);
  return {
    _id: String(review._id),
    name: review.name,
    text: review.text,
    createdAt,
    formattedDate: formatReviewDateUTC(createdAt),
    source: review.source,
  };
}

export async function getApprovedReviews(): Promise<ApprovedReview[]> {
  const deadline = Date.now() + REVIEW_READ_BUDGET_MS;
  await connectToDatabase();

  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    throw new MongoUnavailableError('MongoDB read timed out');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new MongoUnavailableError('MongoDB read timed out'));
  }, remaining);

  try {
    // Native find + AbortSignal: a hung socket is cancelled and the driver
    // closes that socket. Promise.race alone would leave the operation running.
    const reviews = await mongoose.connection
      .collection(Review.collection.name)
      .find(
        { isApproved: true },
        {
          signal: controller.signal,
          maxTimeMS: remaining,
        },
      )
      .sort({ createdAt: -1 })
      .toArray();

    return reviews.map((review) =>
      mapApprovedReview({
        _id: review._id,
        name: String(review.name ?? ''),
        text: String(review.text ?? ''),
        createdAt: review.createdAt as Date | string | undefined,
        source: review.source ? String(review.source) : undefined,
      }),
    );
  } catch (error) {
    if (controller.signal.aborted) {
      throw controller.signal.reason instanceof Error
        ? controller.signal.reason
        : new MongoUnavailableError('MongoDB read timed out');
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
