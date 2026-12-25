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
};

const LOCK_MS = 45_000;
const MAX_AUTO_ATTEMPTS = 6;
const AUTO_RETRY_LIMIT = 20;

type LeadNotifyDoc = {
  _id: unknown;
  notifyLeadText?: string;
  notifyAgentText?: string;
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
        },
      },
    );
  }
}

async function claimPart(
  leadId: string,
  part: NotifyPart,
  allowed: NotifyStatus[],
): Promise<LeadNotifyDoc | null> {
  const now = new Date();
  const lockUntil = new Date(now.getTime() + LOCK_MS);

  const claimed = await Lead.findOneAndUpdate(
    {
      _id: leadId,
      [`notify.${part}.status`]: { $in: allowed },
      $or: [
        { [`notify.${part}.lockUntil`]: null },
        { [`notify.${part}.lockUntil`]: { $exists: false } },
        { [`notify.${part}.lockUntil`]: { $lte: now } },
      ],
    },
    {
      $set: {
        [`notify.${part}.status`]: 'sending',
        [`notify.${part}.lockUntil`]: lockUntil,
        [`notify.${part}.lastAttemptAt`]: now,
      },
      $inc: { [`notify.${part}.attempts`]: 1 },
    },
    { returnDocument: 'after' },
  ).lean();

  return claimed as LeadNotifyDoc | null;
}

async function finishPart(
  leadId: string,
  part: NotifyPart,
  update: Partial<NotifyPartState>,
) {
  await Lead.updateOne(
    { _id: leadId },
    {
      $set: {
        [`notify.${part}.status`]: update.status,
        [`notify.${part}.lastKind`]: update.lastKind ?? '',
        [`notify.${part}.lastError`]: update.lastError ?? '',
        [`notify.${part}.retryable`]: Boolean(update.retryable),
        [`notify.${part}.sentAt`]: update.sentAt ?? null,
        [`notify.${part}.lockUntil`]: null,
        [`notify.${part}.lastAttemptAt`]: new Date(),
      },
    },
  );
}

function failState(kind: TelegramFailKind | string, uncertain: boolean, retryable: boolean) {
  if (uncertain) {
    return {
      status: 'unknown' as const,
      lastKind: kind,
      lastError: 'delivery_uncertain',
      retryable: false,
    };
  }
  return {
    status: 'failed' as const,
    lastKind: kind,
    lastError: kind,
    retryable,
  };
}

export async function deliverLeadPart(
  leadId: string,
  part: NotifyPart,
  mode: 'auto' | 'manual',
): Promise<{
  ok: boolean;
  skipped?: string;
  status?: NotifyStatus;
}> {
  await expireStaleLocks();

  const current = (await Lead.findById(leadId).lean()) as LeadNotifyDoc | null;
  if (!current) return { ok: false, skipped: 'not_found' };
  if (!hasTrackedNotify(current)) {
    return { ok: false, skipped: 'legacy' };
  }

  const state = current.notify?.[part];
  if (!state?.status) return { ok: false, skipped: 'legacy' };
  if (state.status === 'sent') return { ok: true, skipped: 'already_sent', status: 'sent' };

  if (state.status === 'sending' && isLockActive(state.lockUntil, new Date())) {
    return { ok: false, skipped: 'in_progress', status: 'sending' };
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

  const allowed: NotifyStatus[] =
    mode === 'manual'
      ? ['pending', 'failed', 'unknown', 'sending']
      : ['pending', 'failed', 'sending'];

  const claimed = await claimPart(leadId, part, allowed);
  if (!claimed) {
    const latest = (await Lead.findById(leadId).lean()) as LeadNotifyDoc | null;
    const latestStatus = latest?.notify?.[part]?.status;
    if (latestStatus === 'sent') {
      return { ok: true, skipped: 'already_sent', status: 'sent' };
    }
    return { ok: false, skipped: 'in_progress', status: latestStatus };
  }

  const text = String(claimed[textField(part)] || '').trim();
  if (!text) {
    await finishPart(leadId, part, {
      status: 'failed',
      lastKind: 'empty_message',
      lastError: 'empty_message',
      retryable: false,
    });
    return { ok: false, status: 'failed' };
  }

  const result = await notifyTelegram(text, { channel: part, leadId });
  if (result.ok) {
    await finishPart(leadId, part, {
      status: 'sent',
      lastKind: 'ok',
      lastError: '',
      retryable: false,
      sentAt: new Date(),
    });
    logTelegramEvent('lead_part_ok', { channel: part, leadId, mode });
    return { ok: true, status: 'sent' };
  }

  const next = failState(result.kind, result.uncertain, result.retryable);
  await finishPart(leadId, part, next);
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
) {
  const parts = part ? [part] : [...NOTIFY_PARTS];
  const results: Record<string, Awaited<ReturnType<typeof deliverLeadPart>>> = {};
  for (const item of parts) {
    results[item] = await deliverLeadPart(leadId, item, 'manual');
  }
  await evaluateMonitorAndNotify();
  return results;
}

export async function retryPendingLeadNotifications() {
  await expireStaleLocks();

  const leads = await Lead.find({
    $or: [
      {
        'notify.lead.status': { $in: ['pending', 'failed'] },
        notifyLeadText: { $nin: [null, ''] },
      },
      {
        'notify.agent.status': { $in: ['pending', 'failed'] },
        notifyAgentText: { $nin: [null, ''] },
      },
    ],
  })
    .select('_id notify notifyLeadText notifyAgentText')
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
      if (state.status === 'unknown' || state.status === 'sent') continue;
      if (state.status === 'failed' && !state.retryable) continue;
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
  return rest;
}

export function leadHasNotifyProblem(lead: LeadNotifyDoc): boolean {
  if (!hasTrackedNotify(lead)) return false;
  return NOTIFY_PARTS.some((part) => {
    const status = lead.notify?.[part]?.status;
    return status && status !== 'sent';
  });
}
