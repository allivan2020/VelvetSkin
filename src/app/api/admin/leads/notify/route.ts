import { NextResponse } from 'next/server';
import connectToDatabase from '@/lib/mongodb';
import { errorResponse } from '@/lib/api-helpers';
import {
  resendLeadNotifications,
  resolveNotifyIncident,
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

    const { id, part, action, confirmDuplicateRisk } = parsed.data;
    const lead = await Lead.findById(id).lean();
    if (!lead) return errorResponse('Заявку не знайдено', 404);

    if (action === 'resolve') {
      const updated = await resolveNotifyIncident(id);
      return NextResponse.json({
        ok: true,
        lead: updated
          ? sanitizeLeadForAdmin(updated as Record<string, unknown>)
          : sanitizeLeadForAdmin(lead as Record<string, unknown>),
      });
    }

    const results = await resendLeadNotifications(id, part, {
      confirmDuplicateRisk: Boolean(confirmDuplicateRisk),
    });
    const updated = await Lead.findById(id).lean();

    const confirmRequired = Object.values(results).some(
      (item) => item.skipped === 'confirm_required',
    );
    const retryWaitMs = Math.max(
      0,
      ...Object.values(results).map((item) => item.retryWaitMs || 0),
    );
    const retryWait = Object.values(results).some(
      (item) => item.skipped === 'retry_wait',
    );
    const skipped = Object.values(results).every(
      (item) => item.skipped === 'already_sent' || item.ok,
    );
    const inProgress = Object.values(results).some(
      (item) => item.skipped === 'in_progress',
    );

    return NextResponse.json({
      ok: skipped && !inProgress && !confirmRequired && !retryWait,
      confirmRequired,
      retryWait,
      retryWaitMs,
      results,
      lead: updated
        ? sanitizeLeadForAdmin(updated as Record<string, unknown>)
        : null,
    });
  } catch (e) {
    return errorResponse('Помилка повторної відправки', 500, e);
  }
}
