import { createHash, randomUUID } from 'crypto';
import mongoose, { type ClientSession } from 'mongoose';
import { LEAD_READ_BUDGET_MS, withMongoAbort } from '@/lib/mongo-abort';
import Lead from '@/models/Lead';
import LeadIdempotency from '@/models/LeadIdempotency';

export const IDEMPOTENCY_KEY_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const PENDING_WAIT_MS = 8_000;
const PENDING_POLL_MS = 50;
export const STALE_PENDING_MS = 20_000;

export type LeadBusinessPayload = {
  name: string;
  contact: string;
  experience?: string;
  selections?: string[];
  type?: string;
};

export type PreparedLeadPayload = {
  aiSummary: string;
  leadText: string;
  agentText: string;
};

type LeadIdempotencyRecord = {
  _id: string;
  payloadHash?: string;
  claimId?: string;
  leadId?: unknown;
  status?: string;
  updatedAt?: Date | string | null;
  preparedAiSummary?: unknown;
  preparedLeadText?: unknown;
  preparedAgentText?: unknown;
};

export class LostIdempotencyOwnershipError extends Error {
  constructor() {
    super('idempotency_ownership_lost');
    this.name = 'LostIdempotencyOwnershipError';
  }
}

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

function preparedFromRecord(record: {
  preparedAiSummary?: unknown;
  preparedLeadText?: unknown;
  preparedAgentText?: unknown;
} | null): PreparedLeadPayload | null {
  if (
    typeof record?.preparedLeadText !== 'string' ||
    typeof record?.preparedAgentText !== 'string'
  ) {
    return null;
  }
  if (!record.preparedLeadText || !record.preparedAgentText) return null;
  return {
    aiSummary:
      typeof record.preparedAiSummary === 'string' ? record.preparedAiSummary : '',
    leadText: record.preparedLeadText,
    agentText: record.preparedAgentText,
  };
}

export async function findCompletedLeadByKey(key: string) {
  // Reads are abortable. The recovery update below is a write and is not aborted.
  const record = await withMongoAbort(LEAD_READ_BUDGET_MS, (signal) =>
    mongoose.connection
      .collection<LeadIdempotencyRecord>(LeadIdempotency.collection.name)
      .findOne({ _id: key }, { signal, maxTimeMS: LEAD_READ_BUDGET_MS }),
  );
  if (record?.leadId && record.status === 'completed') {
    return record;
  }
  const lead = await withMongoAbort(LEAD_READ_BUDGET_MS, (signal) =>
    mongoose.connection
      .collection(Lead.collection.name)
      .findOne(
        { idempotencyKey: key },
        { signal, maxTimeMS: LEAD_READ_BUDGET_MS, projection: { _id: 1 } },
      ),
  );
  if (!lead) return record;
  await LeadIdempotency.updateOne(
    {
      _id: key,
      status: { $ne: 'completed' },
    },
    {
      $set: {
        leadId: lead._id,
        status: 'completed',
        preparedAiSummary: '',
        preparedLeadText: '',
        preparedAgentText: '',
      },
    },
  );
  const completed = await withMongoAbort(LEAD_READ_BUDGET_MS, (signal) =>
    mongoose.connection
      .collection<LeadIdempotencyRecord>(LeadIdempotency.collection.name)
      .findOne({ _id: key }, { signal, maxTimeMS: LEAD_READ_BUDGET_MS }),
  );
  if (completed?.status === 'completed' && completed.leadId) {
    return completed;
  }
  return {
    ...(record || { _id: key, payloadHash: '' }),
    leadId: lead._id,
    status: 'completed' as const,
  };
}

export function isPendingClaimStale(record: {
  status?: string;
  leadId?: unknown;
  updatedAt?: Date | string | null;
} | null) {
  if (!record || record.status !== 'pending' || record.leadId) return false;
  if (!record.updatedAt) return false;
  return Date.now() - new Date(record.updatedAt).getTime() >= STALE_PENDING_MS;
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
  const claimId = randomUUID();
  try {
    await LeadIdempotency.create({
      _id: key,
      payloadHash,
      claimId,
      status: 'pending',
      leadId: null,
    });
    return { claimed: true as const, claimId };
  } catch (error) {
    const code = (error as { code?: number }).code;
    if (code !== 11000) throw error;
    return { claimed: false as const, claimId: null };
  }
}

export async function takeOverStaleClaim(key: string, payloadHash: string) {
  const staleBefore = new Date(Date.now() - STALE_PENDING_MS);
  const claimId = randomUUID();
  const taken = await LeadIdempotency.findOneAndUpdate(
    {
      _id: key,
      payloadHash,
      status: 'pending',
      leadId: null,
      updatedAt: { $lte: staleBefore },
    },
    { $set: { claimId, updatedAt: new Date() } },
    { returnDocument: 'after' },
  ).lean();
  if (!taken || taken.claimId !== claimId) {
    return { taken: false as const, claimId: null, prepared: null };
  }
  return {
    taken: true as const,
    claimId,
    prepared: preparedFromRecord(taken),
  };
}

export async function storePreparedPayload(
  key: string,
  claimId: string,
  prepared: PreparedLeadPayload,
) {
  const stored = await LeadIdempotency.updateOne(
    {
      _id: key,
      claimId,
      status: 'pending',
      leadId: null,
    },
    {
      $set: {
        preparedAiSummary: prepared.aiSummary,
        preparedLeadText: prepared.leadText,
        preparedAgentText: prepared.agentText,
      },
    },
  );
  return stored.matchedCount === 1;
}

export async function readPreparedPayload(key: string, claimId: string) {
  const record = await withMongoAbort(LEAD_READ_BUDGET_MS, (signal) =>
    mongoose.connection
      .collection<LeadIdempotencyRecord>(LeadIdempotency.collection.name)
      .findOne(
        {
          _id: key,
          claimId,
          status: 'pending',
        },
        { signal, maxTimeMS: LEAD_READ_BUDGET_MS },
      ),
  );
  return preparedFromRecord(record);
}

export async function assertClaimOwnership(
  key: string,
  claimId: string,
  session: ClientSession,
) {
  const owned = await LeadIdempotency.findOneAndUpdate(
    {
      _id: key,
      claimId,
      status: 'pending',
      leadId: null,
    },
    { $set: { updatedAt: new Date() } },
    { session, returnDocument: 'after' },
  ).lean();
  if (!owned) {
    throw new LostIdempotencyOwnershipError();
  }
  return owned;
}

export async function completeIdempotencyKey(
  key: string,
  claimId: string,
  leadId: unknown,
  session: ClientSession,
) {
  const completed = await LeadIdempotency.updateOne(
    {
      _id: key,
      claimId,
      status: 'pending',
      leadId: null,
    },
    {
      $set: {
        leadId,
        status: 'completed',
        preparedAiSummary: '',
        preparedLeadText: '',
        preparedAgentText: '',
      },
    },
    { session },
  );
  if (completed.modifiedCount !== 1) {
    throw new LostIdempotencyOwnershipError();
  }
}

export async function releasePendingClaim(key: string, claimId: string) {
  await LeadIdempotency.deleteOne({
    _id: key,
    claimId,
    status: 'pending',
    leadId: null,
  });
}

export async function isClaimOwner(key: string, claimId: string) {
  const record = await LeadIdempotency.findOne({
    _id: key,
    claimId,
    status: 'pending',
    leadId: null,
  })
    .select('_id')
    .lean();
  return Boolean(record);
}
