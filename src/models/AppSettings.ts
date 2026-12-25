import mongoose from 'mongoose';

const AppSettingsSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, default: 'default' },
    /** Secret iCal/webcal URL of personal calendar (iPhone/Google). Admin only. */
    personalIcsUrl: { type: String, default: '' },
    personalIcsSyncedAt: { type: Date, default: null },
    personalIcsLastError: { type: String, default: '' },
    remindersCronLastAttemptAt: { type: Date, default: null },
    remindersCronLastSuccessAt: { type: Date, default: null },
    remindersCronLastError: { type: String, default: '' },
    busySyncCronLastAttemptAt: { type: Date, default: null },
    busySyncCronLastSuccessAt: { type: Date, default: null },
    busySyncCronLastError: { type: String, default: '' },
    digestLastStatus: { type: String, default: '' },
    digestLastAt: { type: Date, default: null },
    digestLastError: { type: String, default: '' },
    monitorState: { type: String, default: 'ok' },
    monitorFingerprint: { type: String, default: 'ok' },
    monitorChangedAt: { type: Date, default: null },
    monitorLastAlertKey: { type: String, default: '' },
    monitorLastAlertAt: { type: Date, default: null },
  },
  { timestamps: true },
);

export default mongoose.models.AppSettings ||
  mongoose.model('AppSettings', AppSettingsSchema);
