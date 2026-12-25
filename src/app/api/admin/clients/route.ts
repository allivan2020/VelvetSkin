import { NextResponse } from 'next/server';
import connectToDatabase from '@/lib/mongodb';
import { findCollectionWithAbort } from '@/lib/mongo-abort';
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

export async function GET() {
  try {
    await connectToDatabase();
    const clients = await findCollectionWithAbort(
      Client.collection.name,
      {},
      { sort: { updatedAt: -1 } },
    );
    return NextResponse.json(
      clients.map((client) =>
        serializeClientForAdmin(client as Record<string, unknown>),
      ),
    );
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
