import { createHash } from 'crypto';
import Lead from '@/models/Lead';
import LeadIdempotency from '@/models/LeadIdempotency';

export const IDEMPOTENCY_KEY_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const PENDING_WAIT_MS = 8_000;
const PENDING_POLL_MS = 50;
const STALE_PENDING_MS = 20_000;

export type LeadBusinessPayload = {
  name: string;
  contact: string;
  experience?: string;
  selections?: string[];
  type?: string;
};

export function isValidIdempotencyKey(value: string | undefined | null): boolean {
  return Boolean(value && IDEMPOTENCY_KEY_PATTERN.test(value));
}

export function hashLeadPayload(payload: LeadBusinessPayload): string {
  const normalized = {
    name: payload.name.trim(),
    contact: payload.contact.trim(),
    experience: (payload.experience || '').trim(),
    selections: [...(payload.selections || [])].map((item) => item.trim()),
    type: (payload.type || '').trim(),
  };
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function findCompletedLeadByKey(key: string) {
  const record = await LeadIdempotency.findById(key).lean();
  if (record?.leadId && record.status === 'completed') {
    return record;
  }
  const lead = await Lead.findOne({ idempotencyKey: key }).select('_id').lean();
  if (!lead) return record;
  await LeadIdempotency.updateOne(
    { _id: key },
    { $set: { leadId: lead._id, status: 'completed' } },
  );
  return {
    ...(record || { _id: key, payloadHash: '' }),
    leadId: lead._id,
    status: 'completed' as const,
  };
}

export async function waitForCompletedLead(key: string) {
  const deadline = Date.now() + PENDING_WAIT_MS;
  while (Date.now() < deadline) {
    const record = await findCompletedLeadByKey(key);
    if (record?.leadId && record.status === 'completed') return record;
    await sleep(PENDING_POLL_MS);
  }
  return findCompletedLeadByKey(key);
}

export async function claimIdempotencyKey(key: string, payloadHash: string) {
  try {
    await LeadIdempotency.create({
      _id: key,
      payloadHash,
      status: 'pending',
      leadId: null,
    });
    return { claimed: true as const };
  } catch (error) {
    const code = (error as { code?: number }).code;
    if (code !== 11000) throw error;
    return { claimed: false as const };
  }
}

export async function takeOverStaleClaim(key: string, payloadHash: string) {
  const staleBefore = new Date(Date.now() - STALE_PENDING_MS);
  const taken = await LeadIdempotency.findOneAndUpdate(
    {
      _id: key,
      payloadHash,
      status: 'pending',
      leadId: null,
      updatedAt: { $lte: staleBefore },
    },
    { $set: { updatedAt: new Date() } },
    { returnDocument: 'after' },
  ).lean();
  return Boolean(taken);
}

export async function completeIdempotencyKey(key: string, leadId: unknown) {
  await LeadIdempotency.updateOne(
    { _id: key },
    { $set: { leadId, status: 'completed' } },
  );
}

export async function releasePendingClaim(key: string) {
  await LeadIdempotency.deleteOne({
    _id: key,
    status: 'pending',
    leadId: null,
  });
}
