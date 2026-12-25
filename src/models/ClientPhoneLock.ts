import mongoose from 'mongoose';

/**
 * Contact lock for concurrent client writes.
 * `_id` is the contact string, so MongoDB's built-in `_id` uniqueness
 * serializes the same phone without a runtime index sync.
 */
const ClientPhoneLockSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    touchedAt: { type: Date, default: Date.now },
  },
  { versionKey: false },
);

export default mongoose.models.ClientPhoneLock ||
  mongoose.model('ClientPhoneLock', ClientPhoneLockSchema);
