import { NextResponse } from 'next/server';
import connectToDatabase, { MongoUnavailableError } from '@/lib/mongodb';
import {
  aggregateCollectionWithAbort,
  CRM_READ_BUDGET_MS,
  remainingBudget,
} from '@/lib/mongo-abort';
import {
  isMongoUnavailableError,
  MONGO_UNAVAILABLE_MESSAGE,
} from '@/lib/mongo-unavailable';
import Client from '@/models/Client';
import { errorResponse } from '@/lib/api-helpers';
import {
  bookedAppointmentSortPipeline,
  CALENDAR_APPOINTMENT_PROJECTION,
  decodeClientsCursor,
  encodeClientsCursor,
  parseCalendarRange,
  parseClientsLimit,
} from '@/lib/clients-pagination';

export const dynamic = 'force-dynamic';

function serializeAppointment(doc: Record<string, unknown>) {
  return {
    _id: String(doc._id),
    name: typeof doc.name === 'string' ? doc.name : '',
    phone: typeof doc.phone === 'string' ? doc.phone : '',
    nextAppointment:
      typeof doc.nextAppointment === 'string' ? doc.nextAppointment : '',
    nextAppointmentTime:
      typeof doc.nextAppointmentTime === 'string' ? doc.nextAppointmentTime : '',
    nextAppointmentService:
      typeof doc.nextAppointmentService === 'string'
        ? doc.nextAppointmentService
        : '',
  };
}

export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const listMode = searchParams.get('list') === '1';
    const range = parseCalendarRange(
      searchParams.get('from'),
      searchParams.get('to'),
    );

    if (!listMode && !range) {
      return errorResponse('Невірний діапазон дат', 400);
    }

    await connectToDatabase();
    const deadline = Date.now() + CRM_READ_BUDGET_MS;

    if (!listMode && range) {
      const timeoutMs = remainingBudget(deadline);
      if (timeoutMs <= 0) {
        throw new MongoUnavailableError('MongoDB operation timed out');
      }
      const rows = await aggregateCollectionWithAbort(
        Client.collection.name,
        [
          {
            $match: {
              nextAppointment: {
                $type: 'string',
                $gte: range.from,
                $lte: range.to,
              },
            },
          },
          { $project: CALENDAR_APPOINTMENT_PROJECTION },
          {
            $addFields: {
              _sortTime: {
                $cond: [
                  {
                    $and: [
                      { $eq: [{ $type: '$nextAppointmentTime' }, 'string'] },
                      { $gt: [{ $strLenCP: '$nextAppointmentTime' }, 0] },
                    ],
                  },
                  '$nextAppointmentTime',
                  '10:00',
                ],
              },
            },
          },
          { $sort: { nextAppointment: 1, _sortTime: 1, _id: 1 } },
          { $project: { _sortTime: 0 } },
        ],
        timeoutMs,
      );
      return NextResponse.json({
        from: range.from,
        to: range.to,
        appointments: (rows as Record<string, unknown>[]).map(
          serializeAppointment,
        ),
      });
    }

    const limit = parseClientsLimit(searchParams.get('limit'));
    if (limit == null) {
      return errorResponse('Невірний ліміт', 400);
    }
    const cursorRaw = searchParams.get('cursor');
    const cursor = cursorRaw ? decodeClientsCursor(cursorRaw) : null;
    if (cursorRaw && !cursor) {
      return errorResponse('Невірний курсор', 400);
    }
    if (cursor && (cursor.sort !== 'upcoming' || cursor.q !== '')) {
      return errorResponse('Невірний курсор', 400);
    }
    if (cursor && cursor.kind !== 'booked') {
      return errorResponse('Невірний курсор', 400);
    }

    const timeoutMs = remainingBudget(deadline);
    if (timeoutMs <= 0) {
      throw new MongoUnavailableError('MongoDB operation timed out');
    }
    const rows = (await aggregateCollectionWithAbort(
      Client.collection.name,
      bookedAppointmentSortPipeline(
        {
          nextAppointment: { $type: 'string', $gt: '' },
        },
        limit + 1,
        cursor,
      ),
      timeoutMs,
    )) as Record<string, unknown>[];

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    return NextResponse.json({
      appointments: page.map(serializeAppointment),
      nextCursor:
        hasMore && last
          ? encodeClientsCursor({
              sort: 'upcoming',
              q: '',
              doc: last as {
                _id: unknown;
                updatedAt?: unknown;
                nextAppointment?: unknown;
                nextAppointmentTime?: unknown;
              },
            })
          : null,
      hasMore,
    });
  } catch (e) {
    if (isMongoUnavailableError(e)) {
      return errorResponse(MONGO_UNAVAILABLE_MESSAGE, 503);
    }
    return errorResponse('Помилка завантаження записів', 500, e);
  }
}
