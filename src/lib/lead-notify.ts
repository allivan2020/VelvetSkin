import { randomUUID } from 'crypto';
import Lead from '@/models/Lead';
import {
  logTelegramEvent,
  notifyTelegram,
  type TelegramFailKind,
} from '@/lib/telegram';
import { evaluateMonitorAndNotify } from '@/lib/monitor';

export const NOTIFY_PARTS = ['lead', 'agent'] as const;
export type NotifyPart = (typeof NOTIFY_PARTS)[number];

export type NotifyStatus =
  | 'pending'
  | 'sending'
  | 'sent'
  | 'failed'
  | 'unknown';

export type NotifyPartState = {
  status: NotifyStatus;
  attempts: number;
  lastKind: string;
  lastError: string;
  retryable: boolean;
  lastAttemptAt: Date | null;
  sentAt: Date | null;
  lockUntil: Date | null;
  claimId: string | null;
  nextRetryAt: Date | null;
};

export const MAX_AUTO_ATTEMPTS = 6;
const LOCK_MS = 45_000;
const AUTO_RETRY_LIMIT = 20;
const OPEN_LEAD_STATUSES = ['Новий', 'В роботі'];

type LeadNotifyDoc = {
  _id: unknown;
  status?: string;
  notifyLeadText?: string;
  notifyAgentText?: string;
  notifyResolvedAt?: Date | null;
  notify?: {
    lead?: Partial<NotifyPartState>;
    agent?: Partial<NotifyPartState>;
  };
};

export function emptyNotifyPart(): NotifyPartState {
  return {
    status: 'pending',
    attempts: 0,
    lastKind: '',
    lastError: '',
    retryable: false,
    lastAttemptAt: null,
    sentAt: null,
    lockUntil: null,
    claimId: null,
    nextRetryAt: null,
  };
}

export function hasTrackedNotify(lead: LeadNotifyDoc | null | undefined): boolean {
  return Boolean(lead?.notify?.lead?.status || lead?.notify?.agent?.status);
}

function textField(part: NotifyPart): 'notifyLeadText' | 'notifyAgentText' {
  return part === 'lead' ? 'notifyLeadText' : 'notifyAgentText';
}

function isLockActive(lockUntil: Date | string | null | undefined, now: Date) {
  if (!lockUntil) return false;
  return new Date(lockUntil).getTime() > now.getTime();
}

function openStatusFilter() {
  return {
    $or: [
      { status: { $in: OPEN_LEAD_STATUSES } },
      { status: { $exists: false } },
      { status: null },
    ],
  };
}

function openLeadFilter() {
  return {
    notifyResolvedAt: null,
    ...openStatusFilter(),
  };
}

function isOpenLead(lead: LeadNotifyDoc | null | undefined) {
  if (!lead || lead.notifyResolvedAt) return false;
  if (!lead.status) return true;
  return OPEN_LEAD_STATUSES.includes(lead.status);
}

function nextRetryReadyFilter(part: NotifyPart, now: Date) {
  return {
    $or: [
      { [`notify.${part}.nextRetryAt`]: null },
      { [`notify.${part}.nextRetryAt`]: { $exists: false } },
      { [`notify.${part}.nextRetryAt`]: { $lte: now } },
    ],
  };
}

function retryWaitMs(
  nextRetryAt: Date | string | null | undefined,
  now = Date.now(),
) {
  if (!nextRetryAt) return 0;
  return Math.max(0, new Date(nextRetryAt).getTime() - now);
}

function eligiblePartFilter(part: NotifyPart, now: Date) {
  const text = textField(part);
  return {
    [text]: { $nin: [null, ''] },
    $or: [
      {
        [`notify.${part}.status`]: 'pending',
        [`notify.${part}.attempts`]: { $lt: MAX_AUTO_ATTEMPTS },
      },
      {
        [`notify.${part}.status`]: 'failed',
        [`notify.${part}.retryable`]: true,
        [`notify.${part}.attempts`]: { $lt: MAX_AUTO_ATTEMPTS },
      },
    ],
    $and: [nextRetryReadyFilter(part, now)],
  };
}

async function expireStaleLocks(now = new Date()) {
  for (const part of NOTIFY_PARTS) {
    await Lead.updateMany(
      {
        [`notify.${part}.status`]: 'sending',
        [`notify.${part}.lockUntil`]: { $lte: now },
      },
      {
        $set: {
          [`notify.${part}.status`]: 'unknown',
          [`notify.${part}.retryable`]: false,
          [`notify.${part}.lastKind`]: 'timeout',
          [`notify.${part}.lastError`]: 'delivery_uncertain',
          [`notify.${part}.lockUntil`]: null,
          [`notify.${part}.claimId`]: null,
        },
      },
    );
  }
}

function autoClaimFilter(leadId: string, part: NotifyPart, now: Date) {
  return {
    _id: leadId,
    ...openLeadFilter(),
    [textField(part)]: { $nin: [null, ''] },
    $and: [
      {
        $or: [
          {
            [`notify.${part}.status`]: 'pending',
            [`notify.${part}.attempts`]: { $lt: MAX_AUTO_ATTEMPTS },
          },
          {
            [`notify.${part}.status`]: 'failed',
            [`notify.${part}.retryable`]: true,
            [`notify.${part}.attempts`]: { $lt: MAX_AUTO_ATTEMPTS },
          },
        ],
      },
      nextRetryReadyFilter(part, now),
      {
        $or: [
          { [`notify.${part}.lockUntil`]: null },
          { [`notify.${part}.lockUntil`]: { $exists: false } },
          { [`notify.${part}.lockUntil`]: { $lte: now } },
        ],
      },
    ],
  };
}

function manualClaimFilter(
  leadId: string,
  part: NotifyPart,
  now: Date,
  confirmDuplicateRisk: boolean,
) {
  const allowed: NotifyStatus[] = confirmDuplicateRisk
    ? ['pending', 'failed', 'unknown']
    : ['pending', 'failed'];

  return {
    _id: leadId,
    notifyResolvedAt: null,
    [`notify.${part}.status`]: { $in: allowed },
    $and: [
      openStatusFilter(),
      nextRetryReadyFilter(part, now),
      {
        $or: [
          { [`notify.${part}.lockUntil`]: null },
          { [`notify.${part}.lockUntil`]: { $exists: false } },
          { [`notify.${part}.lockUntil`]: { $lte: now } },
        ],
      },
    ],
  };
}

async function claimPart(
  leadId: string,
  part: NotifyPart,
  mode: 'auto' | 'manual',
  confirmDuplicateRisk: boolean,
): Promise<(LeadNotifyDoc & { claimId: string }) | null> {
  const now = new Date();
  const lockUntil = new Date(now.getTime() + LOCK_MS);
  const claimId = randomUUID();
  const filter =
    mode === 'auto'
      ? autoClaimFilter(leadId, part, now)
      : manualClaimFilter(leadId, part, now, confirmDuplicateRisk);

  const claimed = await Lead.findOneAndUpdate(
    filter,
    {
      $set: {
        [`notify.${part}.status`]: 'sending',
        [`notify.${part}.lockUntil`]: lockUntil,
        [`notify.${part}.lastAttemptAt`]: now,
        [`notify.${part}.claimId`]: claimId,
      },
      $inc: { [`notify.${part}.attempts`]: 1 },
    },
    { returnDocument: 'after' },
  ).lean();

  if (!claimed) return null;
  return { ...(claimed as LeadNotifyDoc), claimId };
}

export async function finishNotifyClaim(
  leadId: string,
  part: NotifyPart,
  claimId: string,
  update: Partial<NotifyPartState>,
) {
  const result = await Lead.updateOne(
    {
      _id: leadId,
      [`notify.${part}.status`]: 'sending',
      [`notify.${part}.claimId`]: claimId,
    },
    {
      $set: {
        [`notify.${part}.status`]: update.status,
        [`notify.${part}.lastKind`]: update.lastKind ?? '',
        [`notify.${part}.lastError`]: update.lastError ?? '',
        [`notify.${part}.retryable`]: Boolean(update.retryable),
        [`notify.${part}.sentAt`]: update.sentAt ?? null,
        [`notify.${part}.lockUntil`]: null,
        [`notify.${part}.claimId`]: null,
        [`notify.${part}.nextRetryAt`]: update.nextRetryAt ?? null,
        [`notify.${part}.lastAttemptAt`]: new Date(),
      },
    },
  );
  return result.modifiedCount === 1;
}

function failState(
  kind: TelegramFailKind | string,
  uncertain: boolean,
  retryable: boolean,
  nextRetryAt: Date | null = null,
) {
  if (uncertain) {
    return {
      status: 'unknown' as const,
      lastKind: kind,
      lastError: 'delivery_uncertain',
      retryable: false,
      nextRetryAt: null,
    };
  }
  return {
    status: 'failed' as const,
    lastKind: kind,
    lastError: kind,
    retryable,
    nextRetryAt,
  };
}

export async function deliverLeadPart(
  leadId: string,
  part: NotifyPart,
  mode: 'auto' | 'manual',
  options?: { confirmDuplicateRisk?: boolean },
): Promise<{
  ok: boolean;
  skipped?: string;
  status?: NotifyStatus;
  retryWaitMs?: number;
}> {
  await expireStaleLocks();

  const current = (await Lead.findById(leadId).lean()) as LeadNotifyDoc | null;
  if (!current) return { ok: false, skipped: 'not_found' };
  if (!hasTrackedNotify(current)) {
    return { ok: false, skipped: 'legacy' };
  }
  if (current.notifyResolvedAt) {
    return { ok: false, skipped: 'resolved' };
  }
  if (!isOpenLead(current)) {
    return { ok: false, skipped: 'closed' };
  }

  const state = current.notify?.[part];
  if (!state?.status) return { ok: false, skipped: 'legacy' };
  if (state.status === 'sent') {
    return { ok: true, skipped: 'already_sent', status: 'sent' };
  }

  if (state.status === 'sending' && isLockActive(state.lockUntil, new Date())) {
    return { ok: false, skipped: 'in_progress', status: 'sending' };
  }

  const waitMs = retryWaitMs(state.nextRetryAt);
  if (waitMs > 0) {
    return {
      ok: false,
      skipped: 'retry_wait',
      status: state.status,
      retryWaitMs: waitMs,
    };
  }

  if (mode === 'auto') {
    if (state.status === 'unknown') {
      return { ok: false, skipped: 'uncertain', status: 'unknown' };
    }
    if (state.status === 'failed' && !state.retryable) {
      return { ok: false, skipped: 'not_retryable', status: 'failed' };
    }
    if ((state.attempts || 0) >= MAX_AUTO_ATTEMPTS) {
      return { ok: false, skipped: 'max_attempts', status: state.status };
    }
  }

  if (
    mode === 'manual' &&
    state.status === 'unknown' &&
    !options?.confirmDuplicateRisk
  ) {
    return { ok: false, skipped: 'confirm_required', status: 'unknown' };
  }

  const claimed = await claimPart(
    leadId,
    part,
    mode,
    Boolean(options?.confirmDuplicateRisk),
  );
  if (!claimed) {
    const latest = (await Lead.findById(leadId).lean()) as LeadNotifyDoc | null;
    const latestState = latest?.notify?.[part];
    const latestStatus = latestState?.status;
    if (latest?.notifyResolvedAt) {
      return { ok: false, skipped: 'resolved' };
    }
    if (latest && !isOpenLead(latest)) {
      return { ok: false, skipped: 'closed' };
    }
    if (latestStatus === 'sent') {
      return { ok: true, skipped: 'already_sent', status: 'sent' };
    }
    const latestWaitMs = retryWaitMs(latestState?.nextRetryAt);
    if (latestWaitMs > 0) {
      return {
        ok: false,
        skipped: 'retry_wait',
        status: latestStatus,
        retryWaitMs: latestWaitMs,
      };
    }
    return { ok: false, skipped: 'in_progress', status: latestStatus };
  }

  const text = String(claimed[textField(part)] || '').trim();
  if (!text) {
    await finishNotifyClaim(leadId, part, claimed.claimId, {
      status: 'failed',
      lastKind: 'empty_message',
      lastError: 'empty_message',
      retryable: false,
    });
    return { ok: false, status: 'failed' };
  }

  const result = await notifyTelegram(text, { channel: part, leadId });
  if (result.ok) {
    const finished = await finishNotifyClaim(leadId, part, claimed.claimId, {
      status: 'sent',
      lastKind: 'ok',
      lastError: '',
      retryable: false,
      sentAt: new Date(),
    });
    if (!finished) {
      logTelegramEvent('stale_claim_ignored', {
        channel: part,
        leadId,
        mode,
      });
      const latest = (await Lead.findById(leadId).lean()) as LeadNotifyDoc | null;
      return {
        ok: latest?.notify?.[part]?.status === 'sent',
        skipped: 'stale_claim',
        status: latest?.notify?.[part]?.status,
      };
    }
    logTelegramEvent('lead_part_ok', { channel: part, leadId, mode });
    return { ok: true, status: 'sent' };
  }

  const nextRetryAt =
    result.retryAfterMs && result.retryAfterMs > 0
      ? new Date(Date.now() + result.retryAfterMs)
      : null;
  const next = failState(
    result.kind,
    result.uncertain,
    result.retryable,
    result.deferred ? nextRetryAt : nextRetryAt,
  );
  const finished = await finishNotifyClaim(leadId, part, claimed.claimId, next);
  if (!finished) {
    logTelegramEvent('stale_claim_ignored', { channel: part, leadId, mode });
    const latest = (await Lead.findById(leadId).lean()) as LeadNotifyDoc | null;
    return {
      ok: false,
      skipped: 'stale_claim',
      status: latest?.notify?.[part]?.status,
    };
  }
  logTelegramEvent('lead_part_fail', {
    channel: part,
    leadId,
    mode,
    kind: result.kind,
    uncertain: result.uncertain,
  });
  return { ok: false, status: next.status };
}

export async function deliverLeadNotifications(leadId: string) {
  const lead = await deliverLeadPart(leadId, 'lead', 'auto');
  const agent = await deliverLeadPart(leadId, 'agent', 'auto');
  await evaluateMonitorAndNotify();
  return { lead, agent };
}

export async function resendLeadNotifications(
  leadId: string,
  part?: NotifyPart,
  options?: { confirmDuplicateRisk?: boolean },
) {
  const parts = part ? [part] : [...NOTIFY_PARTS];
  const results: Record<string, Awaited<ReturnType<typeof deliverLeadPart>>> = {};
  for (const item of parts) {
    results[item] = await deliverLeadPart(leadId, item, 'manual', options);
  }
  await evaluateMonitorAndNotify();
  return results;
}

export async function resolveNotifyIncident(leadId: string) {
  const updated = await Lead.findOneAndUpdate(
    { _id: leadId, notifyResolvedAt: null },
    { $set: { notifyResolvedAt: new Date() } },
    { returnDocument: 'after' },
  ).lean();
  await evaluateMonitorAndNotify();
  return updated;
}

export async function retryPendingLeadNotifications() {
  await expireStaleLocks();
  const now = new Date();

  const leads = await Lead.find({
    notifyResolvedAt: null,
    $and: [
      {
        $or: [
          { status: { $in: OPEN_LEAD_STATUSES } },
          { status: { $exists: false } },
          { status: null },
        ],
      },
      {
        $or: [eligiblePartFilter('lead', now), eligiblePartFilter('agent', now)],
      },
    ],
  })
    .select('_id notify notifyLeadText notifyAgentText status notifyResolvedAt')
    .sort({ createdAt: 1 })
    .limit(AUTO_RETRY_LIMIT)
    .lean();

  let attempted = 0;
  for (const lead of leads as LeadNotifyDoc[]) {
    if (!hasTrackedNotify(lead)) continue;
    const id = String(lead._id);
    for (const part of NOTIFY_PARTS) {
      const state = lead.notify?.[part];
      if (!state?.status) continue;
      if (state.status !== 'pending' && state.status !== 'failed') continue;
      await deliverLeadPart(id, part, 'auto');
      attempted += 1;
    }
  }

  logTelegramEvent('retry_sweep', { attempted });
  return { attempted, scanned: leads.length };
}

export function sanitizeLeadForAdmin<T extends Record<string, unknown>>(lead: T) {
  const rest = { ...lead };
  delete rest.notifyLeadText;
  delete rest.notifyAgentText;
  delete rest.idempotencyKey;
  return rest;
}

export function leadHasNotifyProblem(lead: LeadNotifyDoc): boolean {
  if (!hasTrackedNotify(lead) || lead.notifyResolvedAt) return false;
  return NOTIFY_PARTS.some((part) => {
    const status = lead.notify?.[part]?.status;
    return status && status !== 'sent';
  });
}
