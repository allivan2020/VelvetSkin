import connectToDatabase from '@/lib/mongodb';
import Lead from '@/models/Lead';
import Client from '@/models/Client';
import { generateLeadSummary } from '@/lib/groq';
import {
  draftClientReplyUk,
  suggestFreeWindows,
} from '@/lib/appointments';
import {
  busyBlocksToOccupied,
  listUpcomingBusyBlocks,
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
  claimIdempotencyKey,
  completeIdempotencyKey,
  findCompletedLeadByKey,
  hashLeadPayload,
  isValidIdempotencyKey,
  releasePendingClaim,
  takeOverStaleClaim,
  waitForCompletedLead,
} from '@/lib/lead-idempotency';
import { NextResponse } from 'next/server';

const AI_SUMMARY_TIMEOUT_MS = 3_000;

export const createLeadTestHooks: {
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
  const booked = await Client.find({
    nextAppointment: { $exists: true, $nin: [null, ''] },
  })
    .select('nextAppointment nextAppointmentTime')
    .lean();

  let phoneOccupied: ReturnType<typeof busyBlocksToOccupied> = [];
  try {
    const notes = await listUpcomingBusyBlocks(80);
    phoneOccupied = busyBlocksToOccupied(notes);
  } catch (e) {
    console.error('Busy blocks for free windows failed:', e);
  }

  return suggestFreeWindows([
    ...booked.map((c) => ({
      clientId: String(c._id),
      date: String(c.nextAppointment),
      time: (c.nextAppointmentTime as string) || '10:00',
    })),
    ...phoneOccupied,
  ]);
}

function replayResponse(leadId: unknown) {
  return NextResponse.json({ success: true, id: leadId, replayed: true });
}

function conflictResponse() {
  return errorResponse(
    'Цей ключ заявки вже використано з іншими даними.',
    409,
  );
}

function inProgressResponse() {
  return errorResponse('Заявка ще зберігається. Спробуйте ще раз.', 409);
}

async function persistAndNotifyLead(input: {
  name: string;
  contact: string;
  experience?: string;
  selections: string[];
  leadType: string;
  idempotencyKey?: string;
}) {
  const { name, contact, experience, selections, leadType, idempotencyKey } =
    input;

  const aiSummary = await generateLeadSummaryWithTimeout(experience, selections);

  const selectionsText = selections.length
    ? escapeHtml(selections.join(', '))
    : '—';

  let freeWindows: { date: string; time: string }[] = [];
  try {
    freeWindows = await loadFreeWindows();
  } catch (e) {
    console.error('Free windows lookup failed:', e);
  }

  const freeText = freeWindows.length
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

  const newLead = new Lead({
    name,
    contact,
    experience: experience || 'Не вказано',
    selections,
    aiSummary,
    type: leadType,
    status: 'Новий',
    createdAt: new Date(),
    notifyLeadText: leadNotice,
    notifyAgentText: agentFollowUp,
    notify: {
      lead: emptyNotifyPart(),
      agent: emptyNotifyPart(),
    },
    idempotencyKey: idempotencyKey || null,
  });

  if (createLeadTestHooks.beforeSave) {
    await createLeadTestHooks.beforeSave();
  }

  const savedLead = await newLead.save();

  if (idempotencyKey) {
    await completeIdempotencyKey(idempotencyKey, savedLead._id);
  }

  if (createLeadTestHooks.afterSave) {
    await createLeadTestHooks.afterSave();
  }

  // Must await on Vercel — void fire-and-forget is dropped when the isolate freezes.
  // Lead is already stored; Telegram failure must not change the client response.
  try {
    await deliverLeadNotifications(String(savedLead._id));
  } catch (e) {
    console.error(
      JSON.stringify({
        src: 'telegram',
        event: 'lead_delivery_crash',
        leadId: String(savedLead._id),
      }),
    );
    console.error(
      'Lead delivery crashed after save:',
      e instanceof Error ? e.name : 'error',
    );
  }

  return savedLead;
}

async function resolveExistingKey(key: string, payloadHash: string) {
  const existing = await findCompletedLeadByKey(key);
  if (!existing) return null;

  if (existing.payloadHash && existing.payloadHash !== payloadHash) {
    return conflictResponse();
  }

  if (existing.leadId && existing.status === 'completed') {
    return replayResponse(existing.leadId);
  }

  const waited = await waitForCompletedLead(key);
  if (waited?.payloadHash && waited.payloadHash !== payloadHash) {
    return conflictResponse();
  }
  if (waited?.leadId && waited.status === 'completed') {
    return replayResponse(waited.leadId);
  }

  return null;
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
  let claimedHere = false;

  if (keyed && idempotencyKey) {
    const replay = await resolveExistingKey(idempotencyKey, payloadHash);
    if (replay) return replay;

    const claim = await claimIdempotencyKey(idempotencyKey, payloadHash);
    if (claim.claimed) {
      claimedHere = true;
    } else {
      const raced = await resolveExistingKey(idempotencyKey, payloadHash);
      if (raced) return raced;
      const takenOver = await takeOverStaleClaim(idempotencyKey, payloadHash);
      if (!takenOver) {
        return inProgressResponse();
      }
      claimedHere = true;
    }
  }

  const captchaResult = await verifyTurnstile(captcha);
  if (!captchaResult.ok) {
    if (claimedHere && idempotencyKey) {
      await releasePendingClaim(idempotencyKey);
    }
    return errorResponse(captchaResult.error, 403);
  }

  try {
    const savedLead = await persistAndNotifyLead({
      name,
      contact,
      experience,
      selections: safeSelections,
      leadType,
      idempotencyKey: keyed ? idempotencyKey : undefined,
    });
    return NextResponse.json({ success: true, id: savedLead._id });
  } catch (error) {
    if (keyed && idempotencyKey) {
      const recovered = await findCompletedLeadByKey(idempotencyKey);
      if (recovered?.leadId) {
        return replayResponse(recovered.leadId);
      }
      if (claimedHere) {
        await releasePendingClaim(idempotencyKey);
      }
    }
    throw error;
  }
}
