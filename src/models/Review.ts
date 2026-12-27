import mongoose, { Schema, Document } from 'mongoose';

export interface IReview extends Document {
  name: string;
  text: string;
  source: string;
  isApproved: boolean;
  idempotencyKey?: string | null;
  createdAt: Date;
}

const ReviewSchema: Schema = new Schema(
  {
    name: { type: String, required: true },
    text: { type: String, required: true },
    source: { type: String, default: 'Сайт' },
    isApproved: { type: Boolean, default: false },
    /** Public submission key. Uniqueness lives on ReviewIdempotency._id. */
    idempotencyKey: { type: String, default: null },
  },
  { timestamps: true },
);

const Review =
  mongoose.models.Review || mongoose.model<IReview>('Review', ReviewSchema);

export default Review;
