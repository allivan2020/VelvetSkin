import mongoose from 'mongoose';

/**
 * Serializes concurrent client writes for the same phone.
 * Unique index lives on this new collection only — not on Client.phone.
 */
const ClientPhoneLockSchema = new mongoose.Schema(
  {
    phone: { type: String, required: true, unique: true },
  },
  { timestamps: true },
);

export default mongoose.models.ClientPhoneLock ||
  mongoose.model('ClientPhoneLock', ClientPhoneLockSchema);
