import mongoose from 'mongoose';

const NotifyPartSchema = new mongoose.Schema(
  {
    status: {
      type: String,
      enum: ['pending', 'sending', 'sent', 'failed', 'unknown'],
      default: 'pending',
    },
    attempts: { type: Number, default: 0 },
    lastKind: { type: String, default: '' },
    lastError: { type: String, default: '' },
    retryable: { type: Boolean, default: false },
    lastAttemptAt: { type: Date, default: null },
    sentAt: { type: Date, default: null },
    lockUntil: { type: Date, default: null },
    claimId: { type: String, default: null },
    nextRetryAt: { type: Date, default: null },
  },
  { _id: false },
);

const LeadSchema = new mongoose.Schema({
  name: { type: String, required: true },
  contact: { type: String, required: true },
  service: { type: String },
  type: { type: String },
  experience: { type: String },
  selections: [{ type: String }],
  status: {
    type: String,
    enum: ['Новий', 'В роботі', 'Конвертовано', 'Відмова'],
    default: 'Новий',
  },
  // Додаємо поле для поради від нашого ІІ-агента
  aiSummary: { type: String, default: null },
  createdAt: { type: Date, default: Date.now },
  /** Stored Telegram payloads for retry. Admin GET strips these fields. */
  notifyLeadText: { type: String, default: '' },
  notifyAgentText: { type: String, default: '' },
  notify: {
    lead: { type: NotifyPartSchema, default: undefined },
    agent: { type: NotifyPartSchema, default: undefined },
  },
  /** Owner closed the delivery incident. Part statuses stay factual. */
  notifyResolvedAt: { type: Date, default: null },
  /** Client created or updated when the lead was accepted. */
  convertedClientId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Client',
    default: null,
  },
  acceptedAt: { type: Date, default: null },
  /** Client submission key. Not unique here — uniqueness lives on LeadIdempotency._id. */
  idempotencyKey: { type: String, default: null },
});

export default mongoose.models.Lead || mongoose.model('Lead', LeadSchema);
