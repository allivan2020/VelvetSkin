import mongoose, { type ClientSession } from 'mongoose';
import connectToDatabase from '@/lib/mongodb';
import Lead from '@/models/Lead';
import Client from '@/models/Client';
import ClientPhoneLock from '@/models/ClientPhoneLock';
import {
  appointmentValidationError,
  formatSlotUk,
  isFutureAppointmentSlot,
} from '@/lib/appointments';
import { evaluateMonitorAndNotify } from '@/lib/monitor';
import { sanitizeLeadForAdmin } from '@/lib/lead-notify';

const OPEN_LEAD_STATUSES = ['Новий', 'В роботі'];

export class AcceptLeadError extends Error {
  status: number;
  code: string;
  extra?: Record<string, unknown>;

  constructor(
    message: string,
    status: number,
    code: string,
    extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AcceptLeadError';
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export const acceptLeadTestHooks: {
  afterClientWrite?: () => void | Promise<void>;
  beforeLeadConvert?: () => void | Promise<void>;
} = {};

type AcceptLeadInput = {
  leadId: string;
  date: string;
  time: string;
};

type AcceptLeadResult = {
  ok: true;
  alreadyAccepted: boolean;
  client: Record<string, unknown>;
  lead: Record<string, unknown>;
  appointment: { date: string; time: string; service: string };
};

function isOpenLeadStatus(status: unknown): boolean {
  if (status == null || status === '') return true;
  return OPEN_LEAD_STATUSES.includes(String(status));
}

function leadPhone(lead: { contact?: string; phone?: string }): string {
  return String(lead.contact || lead.phone || '').trim() || 'Не вказано';
}

function leadService(lead: { selections?: unknown }): string {
  if (Array.isArray(lead.selections)) {
    return lead.selections.join(', ') || 'Не вказано';
  }
  return String(lead.selections || 'Не вказано');
}

function visitFromLead(service: string) {
  return {
    date: new Date().toLocaleDateString('uk-UA'),
    zones: service
      ? service.split(',').map((item) => item.trim()).filter(Boolean)
      : [],
    notes: 'Заявка з сайту/квізу',
    price: 0,
  };
}

function asPlain(doc: { toObject?: () => Record<string, unknown> } | Record<string, unknown> | null) {
  if (!doc) return null;
  if (typeof (doc as { toObject?: () => Record<string, unknown> }).toObject === 'function') {
    return (doc as { toObject: () => Record<string, unknown> }).toObject();
  }
  return doc as Record<string, unknown>;
}

async function loadIdempotentResult(
  leadId: string,
  session?: ClientSession | null,
): Promise<AcceptLeadResult | null> {
  const query = Lead.findById(leadId);
  if (session) query.session(session);
  const lead = await query.lean();
  if (!lead || lead.status !== 'Конвертовано') return null;

  let client: Record<string, unknown> | null = null;
  if (lead.convertedClientId) {
    const clientQuery = Client.findById(lead.convertedClientId);
    if (session) clientQuery.session(session);
    client = asPlain(await clientQuery.lean());
  }
  if (!client) {
    const phone = leadPhone(lead as { contact?: string });
    const fallbackQuery = Client.findOne({ phone });
    if (session) fallbackQuery.session(session);
    client = asPlain(await fallbackQuery.lean());
  }

  return {
    ok: true,
    alreadyAccepted: true,
    client: client || {},
    lead: sanitizeLeadForAdmin(lead as Record<string, unknown>),
    appointment: {
      date: String(client?.nextAppointment || ''),
      time: String(client?.nextAppointmentTime || ''),
      service: String(client?.nextAppointmentService || ''),
    },
  };
}

async function lockPhone(phone: string, session: ClientSession) {
  await ClientPhoneLock.updateOne(
    { phone },
    { $setOnInsert: { phone }, $set: { updatedAt: new Date() } },
    { upsert: true, session },
  );
}

async function acceptLeadInTransaction(
  input: AcceptLeadInput,
  session: ClientSession,
): Promise<AcceptLeadResult> {
  const existing = await Lead.findById(input.leadId).session(session);
  if (!existing) {
    throw new AcceptLeadError('Заявку не знайдено', 404, 'LEAD_NOT_FOUND');
  }
  if (existing.status === 'Відмова') {
    throw new AcceptLeadError(
      'Заявку вже відхилено. Прийняти її неможливо.',
      409,
      'LEAD_REJECTED',
    );
  }
  if (existing.status === 'Конвертовано') {
    const idempotent = await loadIdempotentResult(input.leadId, session);
    if (!idempotent) {
      throw new AcceptLeadError(
        'Заявку вже прийнято.',
        409,
        'LEAD_ALREADY_ACCEPTED',
      );
    }
    return idempotent;
  }
  if (!isOpenLeadStatus(existing.status)) {
    throw new AcceptLeadError(
      'Заявку не можна прийняти в поточному статусі.',
      409,
      'LEAD_NOT_OPEN',
    );
  }

  const name = String(existing.name || '').trim();
  const phone = leadPhone(existing);
  const service = leadService(existing);
  const source = String(existing.type || 'Сайт');

  await lockPhone(phone, session);

  const client = await Client.findOne({ phone }).session(session);
  if (
    client &&
    isFutureAppointmentSlot(client.nextAppointment, client.nextAppointmentTime)
  ) {
    throw new AcceptLeadError(
      `У клієнта вже є майбутній запис на ${formatSlotUk(
        String(client.nextAppointment),
        client.nextAppointmentTime || '10:00',
      )}. Календар не змінено, заявка лишається в списку.`,
      409,
      'APPOINTMENT_CONFLICT',
      {
        existingAppointment: {
          date: client.nextAppointment,
          time: client.nextAppointmentTime || '10:00',
          service: client.nextAppointmentService || '',
        },
      },
    );
  }

  const appointmentFields = {
    nextAppointment: input.date,
    nextAppointmentTime: input.time,
    nextAppointmentService: service,
  };
  const newVisit = visitFromLead(service);

  let savedClient;
  if (client) {
    client.visits.push(newVisit);
    client.nextAppointment = appointmentFields.nextAppointment;
    client.nextAppointmentTime = appointmentFields.nextAppointmentTime;
    client.nextAppointmentService = appointmentFields.nextAppointmentService;
    client.updatedAt = new Date();
    savedClient = await client.save({ session });
  } else {
    const created = await Client.create(
      [
        {
          name,
          phone,
          source,
          visits: [newVisit],
          ...appointmentFields,
        },
      ],
      { session },
    );
    savedClient = created[0];
  }

  if (acceptLeadTestHooks.afterClientWrite) {
    await acceptLeadTestHooks.afterClientWrite();
  }

  if (acceptLeadTestHooks.beforeLeadConvert) {
    await acceptLeadTestHooks.beforeLeadConvert();
  }

  const converted = await Lead.findOneAndUpdate(
    {
      _id: input.leadId,
      $or: [
        { status: { $in: OPEN_LEAD_STATUSES } },
        { status: { $exists: false } },
        { status: null },
      ],
    },
    {
      $set: {
        status: 'Конвертовано',
        convertedClientId: savedClient._id,
        acceptedAt: new Date(),
        ...(existing.notifyResolvedAt
          ? {}
          : { notifyResolvedAt: new Date() }),
      },
    },
    { returnDocument: 'after', session },
  );

  if (!converted) {
    const idempotent = await loadIdempotentResult(input.leadId, session);
    if (idempotent) return idempotent;
    throw new AcceptLeadError(
      'Заявку не вдалося прийняти. Спробуйте ще раз.',
      409,
      'LEAD_CONVERT_RACE',
    );
  }

  return {
    ok: true,
    alreadyAccepted: false,
    client: asPlain(savedClient) || {},
    lead: sanitizeLeadForAdmin(converted.toObject() as Record<string, unknown>),
    appointment: {
      date: input.date,
      time: input.time,
      service,
    },
  };
}

export async function acceptLead(input: AcceptLeadInput): Promise<AcceptLeadResult> {
  const validationError = appointmentValidationError(input.date, input.time);
  if (validationError) {
    throw new AcceptLeadError(validationError, 400, 'INVALID_APPOINTMENT');
  }

  await connectToDatabase();
  await ClientPhoneLock.syncIndexes();

  const session = await mongoose.startSession();
  let result: AcceptLeadResult | undefined;
  try {
    await session.withTransaction(async () => {
      result = await acceptLeadInTransaction(input, session);
    });
  } catch (error) {
    if (error instanceof AcceptLeadError) throw error;
    const idempotent = await loadIdempotentResult(input.leadId);
    if (idempotent) return idempotent;
    throw error;
  } finally {
    await session.endSession();
  }

  if (!result) {
    const idempotent = await loadIdempotentResult(input.leadId);
    if (idempotent) return idempotent;
    throw new AcceptLeadError(
      'Не вдалося зберегти запис. Спробуйте ще раз.',
      500,
      'ACCEPT_FAILED',
    );
  }

  try {
    await evaluateMonitorAndNotify();
  } catch (error) {
    console.error(
      JSON.stringify({
        src: 'accept-lead',
        event: 'monitor_after_commit_failed',
        leadId: input.leadId,
        kind: error instanceof Error ? error.name : 'error',
      }),
    );
  }

  return result;
}

export async function findFutureAppointmentConflict(phone: string) {
  const client = await Client.findOne({ phone }).lean();
  if (
    !client ||
    !isFutureAppointmentSlot(client.nextAppointment, client.nextAppointmentTime)
  ) {
    return null;
  }
  return client;
}
