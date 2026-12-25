import { randomUUID } from 'crypto';
import mongoose from 'mongoose';
import connectToDatabase from '@/lib/mongodb';
import {
  abortOptions,
  HEALTH_BUDGET_MS,
  remainingBudget,
  withMongoAbort,
} from '@/lib/mongo-abort';
import { isMongoUnavailableError } from '@/lib/mongo-unavailable';
import AppSettings from '@/models/AppSettings';
import Lead from '@/models/Lead';
import { logTelegramEvent, notifyTelegram } from '@/lib/telegram';

const CRON_STALE_MS = 30 * 60 * 60 * 1000;
const CRON_HUNG_MS = 15 * 60 * 1000;
const INITIAL_WAIT_MS = 36 * 60 * 60 * 1000;
const DELIVERY_GRACE_MS = 2 * 60 * 1000;
const ALERT_LOCK_MS = 30_000;
const ALERT_COOLDOWN_MS =
  Number(process.env.MONITOR_ALERT_COOLDOWN_MS) || 15 * 60 * 1000;
export const ALERT_MAX_FAILS = 5;

export type CronHealth =
  | 'ok'
  | 'stale'
  | 'pending'
  | 'failed'
  | 'hung'
  | 'missing'
  | 'disabled';

export type HealthSnapshot = {
  ok: boolean;
  db: boolean;
  remindersCron: CronHealth;
  busySyncCron: CronHealth;
  digest: 'ok' | 'failed' | 'pending';
  telegramDelivery: 'ok' | 'degraded';
  failedCount: number;
};

type CronFields = {
  startedAt?: Date | string | null;
  lastAttemptAt?: Date | string | null;
  lastSuccessAt?: Date | string | null;
  lastResult?: string | null;
};

async function getSettingsDoc() {
  await connectToDatabase();
  const doc = await AppSettings.findOneAndUpdate(
    { key: 'default' },
    { $setOnInsert: { key: 'default', monitorArmedAt: new Date() } },
    { upsert: true, returnDocument: 'after' },
  );
  if (!doc) {
    throw new Error('AppSettings unavailable');
  }
  if (!doc.monitorArmedAt) {
    doc.monitorArmedAt = new Date();
    await doc.save();
  }
  return doc;
}

function cronHealth(
  fields: CronFields,
  now: number,
  armedAt: Date | string | null | undefined,
  disabled = false,
): CronHealth {
  if (disabled) return 'disabled';

  if (fields.lastResult === 'running' && fields.startedAt) {
    if (now - new Date(fields.startedAt).getTime() > CRON_HUNG_MS) {
      return 'hung';
    }
  }

  if (fields.lastResult === 'failed') return 'failed';

  if (fields.lastSuccessAt) {
    return now - new Date(fields.lastSuccessAt).getTime() > CRON_STALE_MS
      ? 'stale'
      : 'ok';
  }

  if (!fields.lastAttemptAt && !fields.startedAt) {
    if (armedAt && now - new Date(armedAt).getTime() > INITIAL_WAIT_MS) {
      return 'missing';
    }
    return 'pending';
  }

  if (fields.lastResult === 'running') return 'pending';
  return 'failed';
}

function cronOk(status: CronHealth) {
  return status === 'ok' || status === 'pending' || status === 'disabled';
}

export async function recordCronStart(job: 'reminders' | 'busySync') {
  const settings = await getSettingsDoc();
  const now = new Date();
  if (job === 'reminders') {
    settings.remindersCronStartedAt = now;
    settings.remindersCronLastAttemptAt = now;
    settings.remindersCronLastResult = 'running';
    settings.remindersCronLastError = '';
  } else {
    settings.busySyncCronStartedAt = now;
    settings.busySyncCronLastAttemptAt = now;
    settings.busySyncCronLastResult = 'running';
    settings.busySyncCronLastError = '';
  }
  await settings.save();
}

export async function recordCronFinish(
  job: 'reminders' | 'busySync',
  result: { ok: boolean; error?: string },
) {
  const settings = await getSettingsDoc();
  const now = new Date();
  const error = (result.error || '').slice(0, 180);

  if (job === 'reminders') {
    settings.remindersCronLastAttemptAt = now;
    settings.remindersCronLastResult = result.ok ? 'ok' : 'failed';
    settings.remindersCronLastError = result.ok ? '' : error;
    if (result.ok) settings.remindersCronLastSuccessAt = now;
  } else {
    settings.busySyncCronLastAttemptAt = now;
    settings.busySyncCronLastResult = result.ok ? 'ok' : 'failed';
    settings.busySyncCronLastError = result.ok ? '' : error;
    if (result.ok) settings.busySyncCronLastSuccessAt = now;
  }

  await settings.save();
}

/** @deprecated Use recordCronStart / recordCronFinish. */
export async function recordCronAttempt(
  job: 'reminders' | 'busySync',
  result: { ok: boolean; error?: string },
) {
  if (result.ok) {
    await recordCronStart(job);
    await recordCronFinish(job, result);
    return;
  }
  await recordCronFinish(job, result);
}

export async function recordDigestResult(result: {
  ok: boolean;
  error?: string;
}) {
  const settings = await getSettingsDoc();
  settings.digestLastAt = new Date();
  settings.digestLastStatus = result.ok ? 'ok' : 'failed';
  settings.digestLastError = result.ok
    ? ''
    : (result.error || 'digest_failed').slice(0, 180);
  await settings.save();
}

export async function pingHealthcheck(
  envName: 'HEALTHCHECKS_REMINDERS_URL' | 'HEALTHCHECKS_BUSY_SYNC_URL',
  ok: boolean,
) {
  const base = process.env[envName]?.trim();
  if (!base) return { ok: true, skipped: true };

  const url = ok ? base : `${base.replace(/\/$/, '')}/fail`;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    const response = await fetch(url, { method: 'GET', signal: controller.signal });
    clearTimeout(timer);
    if (!response.ok) {
      logTelegramEvent('healthcheck_ping_fail', {
        job: envName,
        ok,
        status: response.status,
      });
      return { ok: false, status: response.status };
    }
    logTelegramEvent('healthcheck_ping_ok', { job: envName, ok });
    return { ok: true, status: response.status };
  } catch {
    logTelegramEvent('healthcheck_ping_fail', { job: envName, ok });
    return { ok: false };
  }
}

function problemDeliveryFilter(now = new Date()) {
  const graceBefore = new Date(now.getTime() - DELIVERY_GRACE_MS);
  return {
    notifyResolvedAt: null,
    $and: [
      {
        $or: [
          { status: { $in: ['Новий', 'В роботі'] } },
          { status: { $exists: false } },
          { status: null },
        ],
      },
      {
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
      },
    ],
  };
}

function unavailableHealth(): HealthSnapshot {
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

async function getHealthSettingsDoc(deadline: number) {
  const remaining = remainingBudget(deadline);
  if (remaining <= 0) {
    throw new Error('Health budget exhausted');
  }

  // Health upsert is idempotent: aborting it cannot invent a healthy snapshot.
  const settings = await withMongoAbort(remaining, (signal) =>
    mongoose.connection.collection(AppSettings.collection.name).findOneAndUpdate(
      { key: 'default' },
      { $setOnInsert: { key: 'default', monitorArmedAt: new Date() } },
      abortOptions(
        { upsert: true, returnDocument: 'after' as const, maxTimeMS: remaining },
        signal,
      ),
    ),
  );
  if (!settings) {
    throw new Error('AppSettings unavailable');
  }
  if (!settings.monitorArmedAt) {
    const armRemaining = remainingBudget(deadline);
    if (armRemaining <= 0) {
      throw new Error('Health budget exhausted');
    }
    await withMongoAbort(armRemaining, (signal) =>
      mongoose.connection.collection(AppSettings.collection.name).updateOne(
        { key: 'default', $or: [{ monitorArmedAt: null }, { monitorArmedAt: { $exists: false } }] },
        { $set: { monitorArmedAt: new Date() } },
        abortOptions({ maxTimeMS: armRemaining }, signal),
      ),
    );
    settings.monitorArmedAt = new Date();
  }
  return settings;
}

async function countHealthProblemDeliveries(deadline: number) {
  const remaining = remainingBudget(deadline);
  if (remaining <= 0) {
    throw new Error('Health budget exhausted');
  }
  return withMongoAbort(remaining, (signal) =>
    mongoose.connection
      .collection(Lead.collection.name)
      .countDocuments(problemDeliveryFilter(), { signal, maxTimeMS: remaining }),
  );
}

export const healthTestHooks: {
  afterSettings?: () => void | Promise<void>;
} = {};

export async function getHealthSnapshot(): Promise<HealthSnapshot> {
  const deadline = Date.now() + HEALTH_BUDGET_MS;
  try {
    await connectToDatabase();
  } catch {
    return unavailableHealth();
  }

  let settings: Awaited<ReturnType<typeof getHealthSettingsDoc>>;
  let failedCount = 0;
  try {
    settings = await getHealthSettingsDoc(deadline);
    if (healthTestHooks.afterSettings) {
      await healthTestHooks.afterSettings();
    }
    failedCount = await countHealthProblemDeliveries(deadline);
  } catch (error) {
    if (
      isMongoUnavailableError(error) ||
      (error instanceof Error && error.message === 'Health budget exhausted')
    ) {
      return unavailableHealth();
    }
    throw error;
  }

  const now = Date.now();
  const calendarConfigured = Boolean(settings.personalIcsUrl);

  const remindersCron = cronHealth(
    {
      startedAt: settings.remindersCronStartedAt,
      lastAttemptAt: settings.remindersCronLastAttemptAt,
      lastSuccessAt: settings.remindersCronLastSuccessAt,
      lastResult: settings.remindersCronLastResult,
    },
    now,
    settings.monitorArmedAt,
  );
  const busySyncCron = cronHealth(
    {
      startedAt: settings.busySyncCronStartedAt,
      lastAttemptAt: settings.busySyncCronLastAttemptAt,
      lastSuccessAt: settings.busySyncCronLastSuccessAt,
      lastResult: settings.busySyncCronLastResult,
    },
    now,
    settings.monitorArmedAt,
    !calendarConfigured,
  );
  const digest =
    settings.digestLastStatus === 'failed'
      ? 'failed'
      : settings.digestLastStatus === 'ok'
        ? 'ok'
        : 'pending';
  const telegramDelivery = failedCount > 0 ? 'degraded' : 'ok';

  const ok =
    cronOk(remindersCron) &&
    cronOk(busySyncCron) &&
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

async function claimAlertLock() {
  await getSettingsDoc();
  const now = new Date();
  const claimId = randomUUID();
  const claimed = await AppSettings.findOneAndUpdate(
    {
      key: 'default',
      $or: [
        { monitorAlertLockUntil: null },
        { monitorAlertLockUntil: { $exists: false } },
        { monitorAlertLockUntil: { $lte: now } },
      ],
    },
    {
      $set: {
        monitorAlertLockUntil: new Date(now.getTime() + ALERT_LOCK_MS),
        monitorAlertClaimId: claimId,
      },
    },
    { returnDocument: 'after' },
  );
  if (!claimed || claimed.monitorAlertClaimId !== claimId) return null;
  return { settings: claimed, claimId };
}

async function releaseAlertLock(claimId: string) {
  await AppSettings.updateOne(
    { key: 'default', monitorAlertClaimId: claimId },
    { $set: { monitorAlertLockUntil: null, monitorAlertClaimId: null } },
  );
}

async function saveOwnedAlertState(
  claimId: string,
  patch: Record<string, unknown>,
) {
  const result = await AppSettings.updateOne(
    { key: 'default', monitorAlertClaimId: claimId },
    { $set: patch },
  );
  return result.matchedCount === 1;
}

export async function evaluateMonitorAndNotify() {
  const snapshot = await getHealthSnapshot();
  const fingerprint = fingerprintOf(snapshot);
  const claimed = await claimAlertLock();
  if (!claimed) {
    return { snapshot, changed: false, alerted: false, skipped: 'locked' };
  }

  const { settings, claimId } = claimed;
  try {
    const previous = settings.monitorFingerprint || 'ok';
    const lastDelivered = settings.monitorLastAlertKey || 'ok';
    const now = Date.now();
    const lastAttemptAt = settings.monitorLastAlertAttemptAt
      ? new Date(settings.monitorLastAlertAttemptAt).getTime()
      : 0;
    const inCooldown =
      lastAttemptAt > 0 && now - lastAttemptAt < ALERT_COOLDOWN_MS;
    let failCount = settings.monitorAlertFailCount || 0;
    const justRecovered = snapshot.ok && previous !== 'ok';
    const newIncident = !snapshot.ok && fingerprint !== previous;

    if (justRecovered || newIncident) {
      failCount = 0;
    }

    const basePatch = {
      monitorState: snapshot.ok ? 'ok' : 'degraded',
      monitorFingerprint: fingerprint,
      monitorChangedAt: new Date(),
      monitorAlertFailCount: failCount,
    };

    const continuousIncident =
      fingerprint === lastDelivered &&
      previous === fingerprint &&
      failCount === 0;
    if (continuousIncident) {
      const saved = await saveOwnedAlertState(claimId, basePatch);
      return {
        snapshot,
        changed: fingerprint !== previous,
        alerted: false,
        skipped: saved ? undefined : 'stale_claim',
      };
    }

    const degraded = !snapshot.ok;
    const shouldRecover = snapshot.ok && lastDelivered !== 'ok';
    let alerted = false;

    if ((degraded || shouldRecover) && failCount >= ALERT_MAX_FAILS) {
      const saved = await saveOwnedAlertState(claimId, basePatch);
      return {
        snapshot,
        changed: fingerprint !== previous,
        alerted: false,
        skipped: saved ? 'max_fails' : 'stale_claim',
      };
    }

    if ((degraded || shouldRecover) && inCooldown && failCount > 0) {
      const saved = await saveOwnedAlertState(claimId, basePatch);
      return {
        snapshot,
        changed: fingerprint !== previous,
        alerted: false,
        skipped: saved ? 'cooldown' : 'stale_claim',
      };
    }

    if (degraded) {
      const attemptAt = new Date();
      const ownedAttempt = await saveOwnedAlertState(claimId, {
        ...basePatch,
        monitorLastAlertAttemptAt: attemptAt,
      });
      if (!ownedAttempt) {
        return {
          snapshot,
          changed: fingerprint !== previous,
          alerted: false,
          skipped: 'stale_claim',
        };
      }

      const tg = await notifyTelegram(
        'VelvetSkin: збій сповіщень або cron. Перевірте CRM і /api/health.',
        { channel: 'monitor_alert' },
      );
      alerted = tg.ok;
      const saved = await saveOwnedAlertState(claimId, {
        ...basePatch,
        monitorLastAlertAttemptAt: attemptAt,
        ...(tg.ok
          ? {
              monitorLastAlertKey: fingerprint,
              monitorLastAlertAt: new Date(),
              monitorAlertFailCount: 0,
            }
          : { monitorAlertFailCount: failCount + 1 }),
      });
      logTelegramEvent(tg.ok ? 'alert_ok' : 'alert_fail', {
        channel: 'monitor_alert',
        fingerprint,
      });
      if (!saved) {
        return {
          snapshot,
          changed: fingerprint !== previous,
          alerted: false,
          skipped: 'stale_claim',
        };
      }
    } else if (shouldRecover) {
      const attemptAt = new Date();
      const ownedAttempt = await saveOwnedAlertState(claimId, {
        ...basePatch,
        monitorLastAlertAttemptAt: attemptAt,
      });
      if (!ownedAttempt) {
        return {
          snapshot,
          changed: fingerprint !== previous,
          alerted: false,
          skipped: 'stale_claim',
        };
      }

      const tg = await notifyTelegram(
        'VelvetSkin: сповіщення і cron знову працюють.',
        { channel: 'monitor_recovery' },
      );
      alerted = tg.ok;
      const saved = await saveOwnedAlertState(claimId, {
        ...basePatch,
        monitorLastAlertAttemptAt: attemptAt,
        ...(tg.ok
          ? {
              monitorLastAlertKey: 'ok',
              monitorLastAlertAt: new Date(),
              monitorAlertFailCount: 0,
            }
          : { monitorAlertFailCount: failCount + 1 }),
      });
      logTelegramEvent(tg.ok ? 'recovered' : 'recovery_fail', {
        channel: 'monitor_recovery',
      });
      if (!saved) {
        return {
          snapshot,
          changed: fingerprint !== previous,
          alerted: false,
          skipped: 'stale_claim',
        };
      }
    } else {
      const saved = await saveOwnedAlertState(claimId, basePatch);
      if (!saved) {
        return {
          snapshot,
          changed: fingerprint !== previous,
          alerted: false,
          skipped: 'stale_claim',
        };
      }
    }

    return { snapshot, changed: fingerprint !== previous, alerted };
  } finally {
    await releaseAlertLock(claimId);
  }
}
