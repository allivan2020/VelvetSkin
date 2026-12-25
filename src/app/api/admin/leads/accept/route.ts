import { NextResponse } from 'next/server';
import connectToDatabase from '@/lib/mongodb';
import { errorResponse } from '@/lib/api-helpers';
import { acceptLead, AcceptLeadError } from '@/lib/accept-lead';
import { acceptLeadSchema } from '@/lib/validation';

export async function POST(req: Request) {
  try {
    await connectToDatabase();
    const body = await req.json();
    const parsed = acceptLeadSchema.safeParse(body);
    if (!parsed.success) {
      return errorResponse(
        'Невірна дата або час запису. Перевірте календарну дату і час.',
        400,
      );
    }

    const result = await acceptLead({
      leadId: parsed.data.id,
      date: parsed.data.date,
      time: parsed.data.time,
    });

    return NextResponse.json(result);
  } catch (e) {
    if (e instanceof AcceptLeadError) {
      return NextResponse.json(
        { error: e.message, code: e.code, ...(e.extra || {}) },
        { status: e.status },
      );
    }
    return errorResponse('Не вдалося прийняти заявку. Спробуйте ще раз.', 500, e);
  }
}
