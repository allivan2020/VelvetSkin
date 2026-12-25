import mongoose from 'mongoose';

const AppSettingsSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, default: 'default' },
    /** Secret iCal/webcal URL of personal calendar (iPhone/Google). Admin only. */
    personalIcsUrl: { type: String, default: '' },
    personalIcsSyncedAt: { type: Date, default: null },
    personalIcsLastError: { type: String, default: '' },
    monitorArmedAt: { type: Date, default: null },
    remindersCronStartedAt: { type: Date, default: null },
    remindersCronLastAttemptAt: { type: Date, default: null },
    remindersCronLastSuccessAt: { type: Date, default: null },
    remindersCronLastResult: { type: String, default: '' },
    remindersCronLastError: { type: String, default: '' },
    busySyncCronStartedAt: { type: Date, default: null },
    busySyncCronLastAttemptAt: { type: Date, default: null },
    busySyncCronLastSuccessAt: { type: Date, default: null },
    busySyncCronLastResult: { type: String, default: '' },
    busySyncCronLastError: { type: String, default: '' },
    digestLastStatus: { type: String, default: '' },
    digestLastAt: { type: Date, default: null },
    digestLastError: { type: String, default: '' },
    monitorState: { type: String, default: 'ok' },
    monitorFingerprint: { type: String, default: 'ok' },
    monitorChangedAt: { type: Date, default: null },
    monitorLastAlertKey: { type: String, default: '' },
    monitorLastAlertAt: { type: Date, default: null },
    monitorLastAlertAttemptAt: { type: Date, default: null },
    monitorAlertFailCount: { type: Number, default: 0 },
    monitorAlertLockUntil: { type: Date, default: null },
    monitorAlertClaimId: { type: String, default: null },
  },
  { timestamps: true },
);

export default mongoose.models.AppSettings ||
  mongoose.model('AppSettings', AppSettingsSchema);
