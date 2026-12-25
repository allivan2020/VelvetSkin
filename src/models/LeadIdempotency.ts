import mongoose from 'mongoose';

/**
 * One document per intentional public submission.
 * `_id` is the client-generated idempotency key, so MongoDB uniqueness
 * holds across serverless instances without a runtime index sync.
 */
const LeadIdempotencySchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    payloadHash: { type: String, required: true },
    leadId: { type: mongoose.Schema.Types.ObjectId, default: null },
    status: {
      type: String,
      enum: ['pending', 'completed'],
      default: 'pending',
    },
  },
  { timestamps: true, versionKey: false },
);

export default mongoose.models.LeadIdempotency ||
  mongoose.model('LeadIdempotency', LeadIdempotencySchema);
