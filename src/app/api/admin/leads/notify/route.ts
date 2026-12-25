import { NextResponse } from 'next/server';
import connectToDatabase from '@/lib/mongodb';
import { errorResponse } from '@/lib/api-helpers';
import {
  resendLeadNotifications,
  sanitizeLeadForAdmin,
} from '@/lib/lead-notify';
import { resendLeadNotifySchema } from '@/lib/validation';
import Lead from '@/models/Lead';

export async function POST(req: Request) {
  try {
    await connectToDatabase();
    const body = await req.json();
    const parsed = resendLeadNotifySchema.safeParse(body);
    if (!parsed.success) {
      return errorResponse('ID заявки обов’язковий', 400);
    }

    const { id, part } = parsed.data;
    const lead = await Lead.findById(id).lean();
    if (!lead) return errorResponse('Заявку не знайдено', 404);

    const results = await resendLeadNotifications(id, part);
    const updated = await Lead.findById(id).lean();

    const skipped = Object.values(results).every(
      (item) => item.skipped === 'already_sent' || item.ok,
    );
    const inProgress = Object.values(results).some(
      (item) => item.skipped === 'in_progress',
    );

    return NextResponse.json({
      ok: skipped && !inProgress,
      results,
      lead: updated
        ? sanitizeLeadForAdmin(updated as Record<string, unknown>)
        : null,
    });
  } catch (e) {
    return errorResponse('Помилка повторної відправки', 500, e);
  }
}
