import mongoose from 'mongoose';
import connectToDatabase from '@/lib/mongodb';
import {
  LEAD_READ_BUDGET_MS,
  mongoIsReachable,
  withMongoAbort,
} from '@/lib/mongo-abort';
import { isMongoUnavailableError } from '@/lib/mongo-unavailable';
import Lead from '@/models/Lead';
import Client from '@/models/Client';
import BusyBlock from '@/models/BusyBlock';
import { generateLeadSummary } from '@/lib/groq';
import {
  draftClientReplyUk,
  suggestFreeWindows,
} from '@/lib/appointments';
import {
  busyBlocksToOccupied,
  type BusyBlockRecord,
} from '@/lib/busy-calendar';
import {
  errorResponse,
  escapeHtml,
  getClientIp,
  rateLimit,
  verifyTurnstile,
} from '@/lib/api-helpers';
import {
  deliverLeadNotifications,
  emptyNotifyPart,
} from '@/lib/lead-notify';
import { createLeadSchema } from '@/lib/validation';
import {
  assertClaimOwnership,
  claimIdempotencyKey,
  completeIdempotencyKey,
  findCompletedLeadByKey,
  hashLeadPayload,
  isValidIdempotencyKey,
  LostIdempotencyOwnershipError,
  isPendingClaimStale,
  readPreparedPayload,
  releasePendingClaim,
  storePreparedPayload,
  takeOverStaleClaim,
  waitForCompletedLead,
  type PreparedLeadPayload,
} from '@/lib/lead-idempotency';
import {
  LEAD_CONFLICT_CODE,
  LEAD_IN_PROGRESS_CODE,
} from '@/lib/lead-submit-error';
import { NextResponse } from 'next/server';

const AI_SUMMARY_TIMEOUT_MS = 3_000;

export const createLeadTestHooks: {
  beforeCalendar?: () => void | Promise<void>;
  beforeSave?: () => void | Promise<void>;
  afterSave?: () => void | Promise<void>;
} = {};

function buildFallbackSummary(
  experience: string | undefined,
  selections: string[],
): string {
  const exp = experience || 'не вказано';
  const options = selections.length ? selections.join(', ') : 'не вказані';
  return `Увага майстру: клієнт - досвід: "${exp}". Побажання: ${options}.`;
}

async function generateLeadSummaryWithTimeout(
  experience: string | undefined,
  selections: string[],
): Promise<string> {
  const fallback = buildFallbackSummary(experience, selections);

  if (!experience && selections.length === 0) {
    return fallback;
  }

  try {
    const summary = await Promise.race([
      generateLeadSummary({ experience, selections }),
      new Promise<string>((resolve) =>
        setTimeout(() => resolve(fallback), AI_SUMMARY_TIMEOUT_MS),
      ),
    ]);
    return summary?.trim() || fallback;
  } catch (e) {
    console.error('AI Summary generation failed:', e);
    return fallback;
  }
}

async function loadFreeWindows() {
  const budget = LEAD_READ_BUDGET_MS;
  return withMongoAbort(budget, async (signal) => {
    const booked = await mongoose.connection
      .collection(Client.collection.name)
      .find(
        { nextAppointment: { $exists: true, $nin: [null, ''] } },
        {
          signal,
          maxTimeMS: budget,
          projection: { nextAppointment: 1, nextAppointmentTime: 1 },
        },
      )
      .toArray();

    const now = new Date();
    const end = new Date(now.getTime() + 21 * 86400000);
    const notes = await mongoose.connection
      .collection(BusyBlock.collection.name)
      .find(
        {
          source: 'personal_ics',
          endAt: { $gte: now },
          startAt: { $lte: end },
        },
        { signal, maxTimeMS: budget },
      )
      .sort({ startAt: 1 })
      .limit(80)
      .toArray();
    const phoneOccupied = busyBlocksToOccupied(notes as BusyBlockRecord[]);

    return suggestFreeWindows([
      ...booked.map((c) => ({
        clientId: String(c._id),
        date: String(c.nextAppointment),
        time: (c.nextAppointmentTime as string) || '10:00',
      })),
      ...phoneOccupied,
    ]);
  });
}

function replayResponse(leadId: unknown) {
  return NextResponse.json({ success: true, id: leadId, replayed: true });
}

function conflictResponse() {
  return NextResponse.json(
    {
      error: 'Цей ключ заявки вже використано з іншими даними.',
      code: LEAD_CONFLICT_CODE,
    },
    { status: 409 },
  );
}

function inProgressResponse() {
  return NextResponse.json(
    {
      error: 'Заявка ще зберігається. Спробуйте ще раз.',
      code: LEAD_IN_PROGRESS_CODE,
    },
    { status: 409 },
  );
}

async function prepareLeadPayload(input: {
  name: string;
  contact: string;
  experience?: string;
  selections: string[];
  leadType: string;
  existing?: PreparedLeadPayload | null;
}): Promise<PreparedLeadPayload> {
  if (input.existing?.leadText && input.existing.agentText) {
    return input.existing;
  }

  const { name, contact, experience, selections, leadType } = input;
  const aiSummary = await generateLeadSummaryWithTimeout(experience, selections);

  const selectionsText = selections.length
    ? escapeHtml(selections.join(', '))
    : '—';

  let freeWindows: { date: string; time: string }[] = [];
  let calendarUnavailable = false;
  try {
    if (createLeadTestHooks.beforeCalendar) {
      await createLeadTestHooks.beforeCalendar();
    }
    freeWindows = await loadFreeWindows();
  } catch (e) {
    console.error('Free windows lookup failed:', e);
    calendarUnavailable = true;
    freeWindows = [];
    if (isMongoUnavailableError(e) && !(await mongoIsReachable())) {
      const unreachable =
        e instanceof Error ? e : new Error('MongoDB unavailable');
      throw Object.assign(unreachable, { mongoUnreachable: true });
    }
  }

  const freeText = calendarUnavailable
    ? 'рекомендації щодо вільного часу тимчасово недоступні; попросимо клієнта написати зручний день і час'
    : freeWindows.length
      ? freeWindows.map((w) => `${w.date} ${w.time}`).join(', ')
      : 'немає вільних орієнтирів на найближчі дні';

  const draft = draftClientReplyUk({ name, freeWindows });

  const leadNotice = [
    `🔥 <b>НОВА ЗАЯВКА!</b>`,
    `👤 <b>Ім'я:</b> ${escapeHtml(name)}`,
    `📞 <b>Контакт:</b> ${escapeHtml(contact)}`,
    `🏷 <b>Тип:</b> ${escapeHtml(leadType)}`,
    `✨ <b>Досвід:</b> ${escapeHtml(experience || 'Не вказано')}`,
    `📝 <b>Побажання:</b> ${selectionsText}`,
  ].join('\n');

  const agentFollowUp = [
    `🤖 <b>Асистент CRM</b>`,
    `📊 <b>Порада:</b> ${escapeHtml(aiSummary)}`,
    ``,
    `🗓 <b>Вільні орієнтири:</b> ${escapeHtml(freeText)}`,
    `👉 <b>Наступна дія:</b> /admin → Заявки → Прийняти (обрати дату/час)`,
    ``,
    `📋 <b>Чернетка клієнту</b> (скопіюй сам, бот не надсилає):`,
    escapeHtml(draft),
  ].join('\n');

  return {
    aiSummary,
    leadText: leadNotice,
    agentText: agentFollowUp,
  };
}

async function notifySavedLead(leadId: string) {
  // Must await on Vercel — void fire-and-forget is dropped when the isolate freezes.
  // Lead is already stored; Telegram failure must not change the client response.
  try {
    await deliverLeadNotifications(leadId);
  } catch (e) {
    console.error(
      JSON.stringify({
        src: 'telegram',
        event: 'lead_delivery_crash',
        leadId,
      }),
    );
    console.error(
      'Lead delivery crashed after save:',
      e instanceof Error ? e.name : 'error',
    );
  }
}

async function commitLead(input: {
  name: string;
  contact: string;
  experience?: string;
  selections: string[];
  leadType: string;
  prepared: PreparedLeadPayload;
  idempotencyKey?: string;
  claimId?: string;
}) {
  const {
    name,
    contact,
    experience,
    selections,
    leadType,
    prepared,
    idempotencyKey,
    claimId,
  } = input;

  const leadDoc = {
    name,
    contact,
    experience: experience || 'Не вказано',
    selections,
    aiSummary: prepared.aiSummary,
    type: leadType,
    status: 'Новий',
    createdAt: new Date(),
    notifyLeadText: prepared.leadText,
    notifyAgentText: prepared.agentText,
    notify: {
      lead: emptyNotifyPart(),
      agent: emptyNotifyPart(),
    },
    idempotencyKey: idempotencyKey || null,
  };

  if (!idempotencyKey || !claimId) {
    if (createLeadTestHooks.beforeSave) {
      await createLeadTestHooks.beforeSave();
    }
    const savedLead = await new Lead(leadDoc).save();
    if (createLeadTestHooks.afterSave) {
      await createLeadTestHooks.afterSave();
    }
    await notifySavedLead(String(savedLead._id));
    return savedLead;
  }

  if (createLeadTestHooks.beforeSave) {
    await createLeadTestHooks.beforeSave();
  }

  const session = await mongoose.startSession();
  let savedId: string | null = null;
  try {
    await session.withTransaction(async () => {
      await assertClaimOwnership(idempotencyKey, claimId, session);
      const created = await Lead.create([leadDoc], { session });
      const savedLead = created[0];
      if (!savedLead) {
        throw new Error('lead_create_failed');
      }
      await completeIdempotencyKey(
        idempotencyKey,
        claimId,
        savedLead._id,
        session,
      );
      savedId = String(savedLead._id);
    });
  } finally {
    await session.endSession();
  }

  if (!savedId) {
    throw new Error('lead_commit_failed');
  }

  if (createLeadTestHooks.afterSave) {
    await createLeadTestHooks.afterSave();
  }

  await notifySavedLead(savedId);
  return { _id: savedId };
}

async function settleExistingKey(
  key: string,
  payloadHash: string,
  wait: boolean,
  waitState?: { waited: boolean },
) {
  const existing = await findCompletedLeadByKey(key);
  if (!existing) return null;

  if (existing.payloadHash && existing.payloadHash !== payloadHash) {
    return conflictResponse();
  }

  if (existing.leadId && existing.status === 'completed') {
    return replayResponse(existing.leadId);
  }

  if (!wait || isPendingClaimStale(existing) || waitState?.waited) return null;

  if (waitState) waitState.waited = true;
  const waited = await waitForCompletedLead(key);
  if (waited?.payloadHash && waited.payloadHash !== payloadHash) {
    return conflictResponse();
  }
  if (waited?.leadId && waited.status === 'completed') {
    return replayResponse(waited.leadId);
  }

  return null;
}

function replayCompletedResult(
  recovered: { leadId?: unknown; status?: string; payloadHash?: string } | null,
  payloadHash: string,
) {
  if (!recovered?.leadId || recovered.status !== 'completed') return null;
  if (recovered.payloadHash !== payloadHash) {
    return conflictResponse();
  }
  return replayResponse(recovered.leadId);
}

async function recoverOwnedResult(key: string, payloadHash: string) {
  const recovered = await findCompletedLeadByKey(key);
  return replayCompletedResult(recovered, payloadHash) || inProgressResponse();
}

/** Shared public lead creation — used by /api/leads and legacy /api/admin/leads POST. */
export async function createPublicLead(req: Request) {
  const ip = getClientIp(req);
  const limited = rateLimit(`leads:${ip}`, 3, 60_000);
  if (!limited.ok) {
    return errorResponse('Забагато запитів. Спробуйте пізніше.', 429);
  }

  const body = await req.json();
  const parsed = createLeadSchema.safeParse(body);
  if (!parsed.success) {
    return errorResponse('Невірні дані заявки', 400);
  }

  const { name, contact, experience, selections, type, captcha, idempotencyKey } =
    parsed.data;
  const leadType = type?.trim() || 'Квіз';
  const safeSelections = selections ?? [];
  const payloadHash = hashLeadPayload({
    name,
    contact,
    experience,
    selections: safeSelections,
    type: leadType,
  });

  await connectToDatabase();

  const keyed = Boolean(idempotencyKey && isValidIdempotencyKey(idempotencyKey));
  let claimId: string | null = null;
  let preparedHint: PreparedLeadPayload | null = null;

  if (keyed && idempotencyKey) {
    const waitState = { waited: false };
    const settled = await settleExistingKey(
      idempotencyKey,
      payloadHash,
      true,
      waitState,
    );
    if (settled) return settled;

    const claim = await claimIdempotencyKey(idempotencyKey, payloadHash);
    if (claim.claimed && claim.claimId) {
      claimId = claim.claimId;
    } else {
      const raced = await settleExistingKey(
        idempotencyKey,
        payloadHash,
        true,
        waitState,
      );
      if (raced) return raced;
      const taken = await takeOverStaleClaim(idempotencyKey, payloadHash);
      if (!taken.taken || !taken.claimId) {
        return inProgressResponse();
      }
      claimId = taken.claimId;
      preparedHint = taken.prepared;
    }
  }

  let captchaResult: Awaited<ReturnType<typeof verifyTurnstile>>;
  try {
    captchaResult = await verifyTurnstile(captcha);
  } catch (error) {
    console.error(
      'Turnstile verification threw:',
      error instanceof Error ? error.name : 'error',
    );
    captchaResult = { ok: false, error: 'Капча недоступна' };
  }

  if (!captchaResult.ok) {
    if (claimId && idempotencyKey) {
      await releasePendingClaim(idempotencyKey, claimId);
    }
    return errorResponse(captchaResult.error, 403);
  }

  try {
    const existingPrepared =
      preparedHint ||
      (claimId && idempotencyKey
        ? await readPreparedPayload(idempotencyKey, claimId)
        : null);
    const prepared = await prepareLeadPayload({
      name,
      contact,
      experience,
      selections: safeSelections,
      leadType,
      existing: existingPrepared,
    });

    if (claimId && idempotencyKey) {
      const stored = await storePreparedPayload(
        idempotencyKey,
        claimId,
        prepared,
      );
      if (!stored) {
        return recoverOwnedResult(idempotencyKey, payloadHash);
      }
    }

    const savedLead = await commitLead({
      name,
      contact,
      experience,
      selections: safeSelections,
      leadType,
      prepared,
      idempotencyKey: keyed ? idempotencyKey : undefined,
      claimId: claimId || undefined,
    });
    return NextResponse.json({ success: true, id: savedLead._id });
  } catch (error) {
    const unreachable =
      Boolean((error as { mongoUnreachable?: boolean }).mongoUnreachable) ||
      (isMongoUnavailableError(error) && !(await mongoIsReachable()));
    if (keyed && idempotencyKey && !unreachable) {
      const recovered = await findCompletedLeadByKey(idempotencyKey);
      const replay = replayCompletedResult(recovered, payloadHash);
      if (replay) return replay;
      if (error instanceof LostIdempotencyOwnershipError) {
        return inProgressResponse();
      }
      if (claimId) {
        await releasePendingClaim(idempotencyKey, claimId);
      }
    }
    throw error;
  }
}
