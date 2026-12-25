import { NextRequest, NextResponse } from 'next/server';
import connectToDatabase from '@/lib/mongodb';
import { findCollectionWithAbort } from '@/lib/mongo-abort';
import { isMongoUnavailableError } from '@/lib/mongo-unavailable';
import Client from '@/models/Client';
import { buildIcsCalendar } from '@/lib/appointments';
import { timingSafeEqual } from 'crypto';

export const dynamic = 'force-dynamic';

function tokensMatch(provided: string, expected: string): boolean {
  try {
    const a = Buffer.from(provided);
    const b = Buffer.from(expected);
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export async function GET(req: NextRequest) {
  const expected = process.env.CALENDAR_FEED_TOKEN?.trim();
  if (!expected || expected.length < 16) {
    return NextResponse.json(
      { error: 'Calendar feed is not configured' },
      { status: 503 },
    );
  }

  const token = req.nextUrl.searchParams.get('token') || '';
  if (!tokensMatch(token, expected)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    await connectToDatabase();
    const clients = await findCollectionWithAbort(
      Client.collection.name,
      { nextAppointment: { $exists: true, $nin: [null, ''] } },
      {
        projection: {
          name: 1,
          phone: 1,
          nextAppointment: 1,
          nextAppointmentTime: 1,
          nextAppointmentService: 1,
        },
      },
    );

    const events = clients.map((c) => {
      const id = String(c._id);
      const time = String(c.nextAppointmentTime || '10:00');
      const service = String(c.nextAppointmentService || '');
      return {
        uid: `velvetskin-${id}@velvetskinzp.com`,
        summary: `VelvetSkin: ${String(c.name ?? '')}`,
        description: [
          c.phone ? `Тел: ${c.phone}` : '',
          service ? `Послуга: ${service}` : '',
        ]
          .filter(Boolean)
          .join('\n'),
        date: c.nextAppointment as string,
        time,
        durationMinutes: 60,
      };
    });

    const ics = buildIcsCalendar(events, 'VelvetSkin CRM');

    return new NextResponse(ics, {
      status: 200,
      headers: {
        'Content-Type': 'text/calendar; charset=utf-8',
        'Content-Disposition': 'inline; filename="velvetskin.ics"',
        'Cache-Control': 'no-store, max-age=0',
      },
    });
  } catch (e) {
    console.error('Calendar feed error:', e);
    if (isMongoUnavailableError(e)) {
      return NextResponse.json({ error: 'Feed unavailable' }, { status: 503 });
    }
    return NextResponse.json({ error: 'Feed error' }, { status: 500 });
  }
}
