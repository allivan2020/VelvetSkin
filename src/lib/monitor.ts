import connectToDatabase from '@/lib/mongodb';
import AppSettings from '@/models/AppSettings';
import Lead from '@/models/Lead';
import { logTelegramEvent, notifyTelegram } from '@/lib/telegram';

const CRON_STALE_MS = 30 * 60 * 60 * 1000;
const DELIVERY_GRACE_MS = 2 * 60 * 1000;

export type HealthSnapshot = {
  ok: boolean;
  db: boolean;
  remindersCron: 'ok' | 'stale' | 'pending';
  busySyncCron: 'ok' | 'stale' | 'pending';
  digest: 'ok' | 'failed' | 'pending';
  telegramDelivery: 'ok' | 'degraded';
  failedCount: number;
};

function cronStatus(
  lastAttemptAt: Date | string | null | undefined,
  now: number,
): 'ok' | 'stale' | 'pending' {
  if (!lastAttemptAt) return 'pending';
  return now - new Date(lastAttemptAt).getTime() > CRON_STALE_MS ? 'stale' : 'ok';
}

async function getSettingsDoc() {
  await connectToDatabase();
  const doc = await AppSettings.findOneAndUpdate(
    { key: 'default' },
    { $setOnInsert: { key: 'default' } },
    { upsert: true, returnDocument: 'after' },
  );
  if (!doc) {
    throw new Error('AppSettings unavailable');
  }
  return doc;
}

export async function recordCronAttempt(
  job: 'reminders' | 'busySync',
  result: { ok: boolean; error?: string },
) {
  const settings = await getSettingsDoc();
  const now = new Date();
  const error = (result.error || '').slice(0, 180);

  if (job === 'reminders') {
    settings.remindersCronLastAttemptAt = now;
    settings.remindersCronLastError = result.ok ? '' : error;
    if (result.ok) settings.remindersCronLastSuccessAt = now;
  } else {
    settings.busySyncCronLastAttemptAt = now;
    settings.busySyncCronLastError = result.ok ? '' : error;
    if (result.ok) settings.busySyncCronLastSuccessAt = now;
  }

  await settings.save();
}

export async function recordDigestResult(result: {
  ok: boolean;
  error?: string;
}) {
  const settings = await getSettingsDoc();
  settings.digestLastAt = new Date();
  settings.digestLastStatus = result.ok ? 'ok' : 'failed';
  settings.digestLastError = result.ok ? '' : (result.error || 'digest_failed').slice(0, 180);
  await settings.save();
}

export async function pingHealthcheck(
  envName: 'HEALTHCHECKS_REMINDERS_URL' | 'HEALTHCHECKS_BUSY_SYNC_URL',
  ok: boolean,
) {
  const base = process.env[envName]?.trim();
  if (!base) return;

  const url = ok ? base : `${base.replace(/\/$/, '')}/fail`;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    await fetch(url, { method: 'GET', signal: controller.signal });
    clearTimeout(timer);
    logTelegramEvent('healthcheck_ping_ok', { job: envName, ok });
  } catch {
    logTelegramEvent('healthcheck_ping_fail', { job: envName, ok });
  }
}

async function countProblemDeliveries(now = new Date()) {
  const graceBefore = new Date(now.getTime() - DELIVERY_GRACE_MS);
  return Lead.countDocuments({
    $or: [
      { 'notify.lead.status': { $in: ['failed', 'unknown'] } },
      { 'notify.agent.status': { $in: ['failed', 'unknown'] } },
      {
        'notify.lead.status': { $in: ['pending', 'sending'] },
        createdAt: { $lte: graceBefore },
      },
      {
        'notify.agent.status': { $in: ['pending', 'sending'] },
        createdAt: { $lte: graceBefore },
      },
    ],
  });
}

export async function getHealthSnapshot(): Promise<HealthSnapshot> {
  try {
    await connectToDatabase();
  } catch {
    return {
      ok: false,
      db: false,
      remindersCron: 'pending',
      busySyncCron: 'pending',
      digest: 'pending',
      telegramDelivery: 'degraded',
      failedCount: 0,
    };
  }

  const now = Date.now();
  const settings = await AppSettings.findOne({ key: 'default' }).lean();
  const failedCount = await countProblemDeliveries();

  const remindersCron = cronStatus(settings?.remindersCronLastAttemptAt, now);
  const busySyncCron = cronStatus(settings?.busySyncCronLastAttemptAt, now);
  const digest =
    settings?.digestLastStatus === 'failed'
      ? 'failed'
      : settings?.digestLastStatus === 'ok'
        ? 'ok'
        : 'pending';
  const telegramDelivery = failedCount > 0 ? 'degraded' : 'ok';

  const ok =
    remindersCron !== 'stale' &&
    busySyncCron !== 'stale' &&
    digest !== 'failed' &&
    telegramDelivery === 'ok';

  return {
    ok,
    db: true,
    remindersCron,
    busySyncCron,
    digest,
    telegramDelivery,
    failedCount,
  };
}

function fingerprintOf(snapshot: HealthSnapshot): string {
  if (snapshot.ok) return 'ok';
  return [
    snapshot.db ? 'db1' : 'db0',
    snapshot.remindersCron,
    snapshot.busySyncCron,
    snapshot.digest,
    snapshot.telegramDelivery,
  ].join('|');
}

export async function evaluateMonitorAndNotify() {
  const snapshot = await getHealthSnapshot();
  const fingerprint = fingerprintOf(snapshot);
  const settings = await getSettingsDoc();
  const previous = settings.monitorFingerprint || 'ok';

  if (fingerprint === previous && fingerprint === (settings.monitorLastAlertKey || previous)) {
    return { snapshot, changed: false, alerted: false };
  }

  const degraded = !snapshot.ok;
  const recovered = snapshot.ok && previous !== 'ok';
  let alerted = false;

  if (fingerprint !== settings.monitorLastAlertKey) {
    if (degraded) {
      const tg = await notifyTelegram(
        'VelvetSkin: збій сповіщень або cron. Перевірте CRM і /api/health.',
        { channel: 'monitor_alert' },
      );
      alerted = tg.ok;
      logTelegramEvent(tg.ok ? 'alert_ok' : 'alert_fail', {
        channel: 'monitor_alert',
        fingerprint,
      });
    } else if (recovered) {
      const tg = await notifyTelegram(
        'VelvetSkin: сповіщення і cron знову працюють.',
        { channel: 'monitor_recovery' },
      );
      alerted = tg.ok;
      logTelegramEvent(tg.ok ? 'recovered' : 'recovery_fail', {
        channel: 'monitor_recovery',
      });
    }

    settings.monitorLastAlertKey = fingerprint;
    settings.monitorLastAlertAt = new Date();
  }

  settings.monitorState = snapshot.ok ? 'ok' : 'degraded';
  settings.monitorFingerprint = fingerprint;
  settings.monitorChangedAt = new Date();
  await settings.save();

  return { snapshot, changed: fingerprint !== previous, alerted };
}
