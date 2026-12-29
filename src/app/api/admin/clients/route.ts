import { NextResponse } from 'next/server';
import mongoose from 'mongoose';
import connectToDatabase, { MongoUnavailableError } from '@/lib/mongodb';
import {
  aggregateCollectionWithAbort,
  countCollectionWithAbort,
  CRM_READ_BUDGET_MS,
  findCollectionWithAbort,
  remainingBudget,
} from '@/lib/mongo-abort';
import { serializeClientForAdmin } from '@/lib/crm-serialize';
import {
  isMongoUnavailableError,
  MONGO_UNAVAILABLE_MESSAGE,
} from '@/lib/mongo-unavailable';
import Client from '@/models/Client';
import { errorResponse } from '@/lib/api-helpers';
import {
  createClientSchema,
  objectIdSchema,
  patchClientSchema,
} from '@/lib/validation';
import { formatSlotUk, isFutureAppointmentSlot } from '@/lib/appointments';
import { AcceptLeadError } from '@/lib/accept-lead';
import { withPhoneLock } from '@/lib/phone-lock';
import {
  bookedAppointmentSortPipeline,
  BOOKED_APPOINTMENT_FILTER,
  CLIENTS_UPCOMING_LIMIT,
  clientsPhaseMatch,
  decodeClientsCursor,
  encodeClientsCursor,
  NEWEST_CLIENTS_SORT,
  nextClientsPhase,
  parseClientsLimit,
  parseClientsSearch,
  parseClientsSort,
  startClientsPhase,
  UNBOOKED_CLIENTS_SORT,
  type ClientsCursor,
  type ClientsCursorKind,
  type ClientsSort,
} from '@/lib/clients-pagination';

function serializeClient(doc: Record<string, unknown>) {
  return serializeClientForAdmin({
    ...doc,
    _id: String(doc._id),
  });
}

async function loadClientsPage(input: {
  limit: number;
  sort: ClientsSort;
  q: string;
  cursor: ClientsCursor | null;
}) {
  const deadline = Date.now() + CRM_READ_BUDGET_MS;
  const rows: Record<string, unknown>[] = [];
  let phase: ClientsCursorKind | null = startClientsPhase(
    input.sort,
    input.cursor,
  );
  let phaseCursor = input.cursor;

  while (phase && rows.length < input.limit + 1) {
    const timeoutMs = remainingBudget(deadline);
    if (timeoutMs <= 0) {
      throw new MongoUnavailableError('MongoDB operation timed out');
    }
    const need = input.limit + 1 - rows.length;
    const match = clientsPhaseMatch({
      sort: input.sort,
      q: input.q,
      phase,
      cursor: phaseCursor,
    });
    const batch =
      input.sort === 'upcoming' && phase === 'booked'
        ? await aggregateCollectionWithAbort(
            Client.collection.name,
            bookedAppointmentSortPipeline(match, need, phaseCursor),
            timeoutMs,
          )
        : await findCollectionWithAbort(Client.collection.name, match, {
            sort:
              input.sort === 'newest'
                ? { ...NEWEST_CLIENTS_SORT }
                : { ...UNBOOKED_CLIENTS_SORT },
            limit: need,
            timeoutMs,
          });
    rows.push(...(batch as Record<string, unknown>[]));
    phase = nextClientsPhase(input.sort, phase);
    phaseCursor = null;
  }

  return rows;
}

async function loadUpcomingPreview(timeoutMs: number) {
  const rows = await aggregateCollectionWithAbort(
    Client.collection.name,
    bookedAppointmentSortPipeline(
      BOOKED_APPOINTMENT_FILTER,
      CLIENTS_UPCOMING_LIMIT,
    ),
    timeoutMs,
  );
  return (rows as Record<string, unknown>[]).map(serializeClient);
}

export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const idRaw = searchParams.get('id');
    if (idRaw) {
      const idResult = objectIdSchema.safeParse(idRaw);
      if (!idResult.success) {
        return errorResponse('ID обов’язковий', 400);
      }
      await connectToDatabase();
      const rows = await findCollectionWithAbort(
        Client.collection.name,
        { _id: new mongoose.Types.ObjectId(idResult.data) },
        { limit: 1 },
      );
      const doc = rows[0] as Record<string, unknown> | undefined;
      if (!doc) return errorResponse('Клієнта не знайдено', 404);
      return NextResponse.json({ client: serializeClient(doc) });
    }

    const limit = parseClientsLimit(searchParams.get('limit'));
    if (limit == null) {
      return errorResponse('Невірний ліміт', 400);
    }
    const sort = parseClientsSort(searchParams.get('sort'));
    if (sort == null) {
      return errorResponse('Невірне сортування', 400);
    }
    const q = parseClientsSearch(searchParams.get('q'));
    if (q == null) {
      return errorResponse('Невірний пошук', 400);
    }

    const cursorRaw = searchParams.get('cursor');
    const cursor = cursorRaw ? decodeClientsCursor(cursorRaw) : null;
    if (cursorRaw && !cursor) {
      return errorResponse('Невірний курсор', 400);
    }
    if (cursor && (cursor.sort !== sort || cursor.q !== q)) {
      return errorResponse('Невірний курсор', 400);
    }

    await connectToDatabase();
    const deadline = Date.now() + CRM_READ_BUDGET_MS;
    const rows = await loadClientsPage({ limit, sort, q, cursor });
    const timeoutMs = remainingBudget(deadline);
    if (timeoutMs <= 0) {
      throw new MongoUnavailableError('MongoDB operation timed out');
    }
    const total = await countCollectionWithAbort(
      Client.collection.name,
      {},
      timeoutMs,
    );
    const upcomingTimeout = remainingBudget(deadline);
    if (upcomingTimeout <= 0) {
      throw new MongoUnavailableError('MongoDB operation timed out');
    }
    const upcoming = await loadUpcomingPreview(upcomingTimeout);

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];

    return NextResponse.json({
      clients: page.map(serializeClient),
      nextCursor:
        hasMore && last
          ? encodeClientsCursor({
              sort,
              q,
              doc: last as {
                _id: unknown;
                updatedAt?: unknown;
                nextAppointment?: unknown;
                nextAppointmentTime?: unknown;
              },
            })
          : null,
      hasMore,
      total,
      upcoming,
    });
  } catch (e) {
    if (isMongoUnavailableError(e)) {
      return errorResponse(MONGO_UNAVAILABLE_MESSAGE, 503);
    }
    return errorResponse('Помилка завантаження бази клієнтів', 500, e);
  }
}

export async function POST(req: Request) {
  try {
    await connectToDatabase();
    const body = await req.json();
    const parsed = createClientSchema.safeParse(body);
    if (!parsed.success) {
      return errorResponse(
        'Невірні дані клієнта. Перевірте дату і час запису.',
        400,
      );
    }

    const {
      name,
      phone,
      source,
      date,
      service,
      notes,
      nextAppointment,
      nextAppointmentTime,
      nextAppointmentService,
    } = parsed.data;

    const newVisit = {
      date: date || new Date().toLocaleDateString('uk-UA'),
      zones: service ? service.split(',').map((s) => s.trim()) : [],
      notes: notes || 'Заявка з сайту/квізу',
      price: 0,
    };

    const appointmentFields = {
      ...(nextAppointment !== undefined && {
        nextAppointment: nextAppointment || '',
      }),
      ...(nextAppointmentTime !== undefined && {
        nextAppointmentTime: nextAppointmentTime || '',
      }),
      ...(nextAppointmentService !== undefined && {
        nextAppointmentService: nextAppointmentService || service || '',
      }),
    };

    const result = await withPhoneLock(phone, async (session) => {
      const existingClient = await Client.findOne({ phone }).session(session);

      if (
        existingClient &&
        (nextAppointment !== undefined || nextAppointmentTime !== undefined) &&
        isFutureAppointmentSlot(
          existingClient.nextAppointment,
          existingClient.nextAppointmentTime,
        )
      ) {
        throw new AcceptLeadError(
          `У клієнта вже є майбутній запис на ${formatSlotUk(
            String(existingClient.nextAppointment),
            existingClient.nextAppointmentTime || '10:00',
          )}. Календар не змінено.`,
          409,
          'APPOINTMENT_CONFLICT',
          {
            existingAppointment: {
              date: existingClient.nextAppointment,
              time: existingClient.nextAppointmentTime || '10:00',
              service: existingClient.nextAppointmentService || '',
            },
          },
        );
      }

      if (existingClient) {
        existingClient.visits.push(newVisit);
        if (appointmentFields.nextAppointment !== undefined) {
          existingClient.nextAppointment = appointmentFields.nextAppointment;
        }
        if (appointmentFields.nextAppointmentTime !== undefined) {
          existingClient.nextAppointmentTime =
            appointmentFields.nextAppointmentTime;
        }
        if (appointmentFields.nextAppointmentService !== undefined) {
          existingClient.nextAppointmentService =
            appointmentFields.nextAppointmentService;
        }
        existingClient.updatedAt = new Date();
        await existingClient.save({ session });
        return {
          status: 200 as const,
          body: {
            message: 'Клієнта знайдено, історію візитів оновлено',
            client: existingClient,
          },
        };
      }

      const created = await Client.create(
        [
          {
            name,
            phone,
            source: source || 'Сайт',
            visits: [newVisit],
            ...appointmentFields,
          },
        ],
        { session },
      );

      return { status: 201 as const, body: created[0] };
    });

    return NextResponse.json(result.body, { status: result.status });
  } catch (e) {
    if (e instanceof AcceptLeadError) {
      return NextResponse.json(
        { error: e.message, code: e.code, ...(e.extra || {}) },
        { status: e.status },
      );
    }
    return errorResponse('Помилка створення або оновлення клієнта', 500, e);
  }
}

export async function PATCH(req: Request) {
  try {
    await connectToDatabase();
    const body = await req.json();
    const parsed = patchClientSchema.safeParse(body);
    if (!parsed.success) {
      return errorResponse(
        'Невірні дані оновлення. Перевірте дату і час запису.',
        400,
      );
    }

    const {
      id,
      visits,
      nextAppointment,
      nextAppointmentTime,
      nextAppointmentService,
      generalNotes,
    } = parsed.data;

    const updatedClient = await Client.findByIdAndUpdate(
      id,
      {
        ...(visits && { visits }),
        ...(nextAppointment !== undefined && { nextAppointment }),
        ...(nextAppointmentTime !== undefined && { nextAppointmentTime }),
        ...(nextAppointmentService !== undefined && {
          nextAppointmentService,
        }),
        ...(generalNotes !== undefined && { generalNotes }),
      },
      { new: true },
    );

    if (!updatedClient) return errorResponse('Клієнта не знайдено', 404);
    return NextResponse.json(updatedClient);
  } catch (e) {
    return errorResponse('Помилка оновлення клієнта', 500, e);
  }
}

export async function DELETE(req: Request) {
  try {
    await connectToDatabase();
    const { searchParams } = new URL(req.url);
    const idResult = objectIdSchema.safeParse(searchParams.get('id'));
    if (!idResult.success) {
      return errorResponse('ID не вказано', 400);
    }

    const deleted = await Client.findByIdAndDelete(idResult.data);
    if (!deleted) return errorResponse('Клієнта не знайдено', 404);

    return NextResponse.json({ message: 'Клієнта видалено' });
  } catch (e) {
    return errorResponse('Помилка видалення', 500, e);
  }
}
