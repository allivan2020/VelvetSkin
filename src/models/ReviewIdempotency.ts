import mongoose from 'mongoose';

/**
 * One document per intentional public review submission.
 * `_id` is the client-generated idempotency key, so MongoDB uniqueness
 * holds across serverless instances without a runtime index sync.
 * Completed records keep the payload hash and review id only.
 */
const ReviewIdempotencySchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    payloadHash: { type: String, required: true },
    claimId: { type: String, required: true },
    reviewId: { type: mongoose.Schema.Types.ObjectId, default: null },
    status: {
      type: String,
      enum: ['pending', 'completed'],
      default: 'pending',
    },
  },
  { timestamps: true, versionKey: false },
);

export default mongoose.models.ReviewIdempotency ||
  mongoose.model('ReviewIdempotency', ReviewIdempotencySchema);
