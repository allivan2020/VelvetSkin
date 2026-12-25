import { NextResponse } from 'next/server';
import connectToDatabase from '@/lib/mongodb';
import { findCollectionWithAbort } from '@/lib/mongo-abort';
import { serializeLeadForAdmin } from '@/lib/crm-serialize';
import Lead from '@/models/Lead';
import { errorResponse } from '@/lib/api-helpers';
import { resolveNotifyIncident, sanitizeLeadForAdmin } from '@/lib/lead-notify';
import { objectIdSchema, patchLeadSchema } from '@/lib/validation';
import { createPublicLead } from '@/lib/create-lead';
import {
  isMongoUnavailableError,
  MONGO_UNAVAILABLE_MESSAGE,
} from '@/lib/mongo-unavailable';

export async function GET() {
  try {
    await connectToDatabase();
    const leads = await findCollectionWithAbort(
      Lead.collection.name,
      {
        $or: [
          { status: { $in: ['Новий', 'В роботі'] } },
          { status: { $exists: false } },
          { status: null },
        ],
      },
      { sort: { createdAt: -1 } },
    );
    return NextResponse.json(
      leads.map((lead) =>
        sanitizeLeadForAdmin(
          serializeLeadForAdmin(lead as Record<string, unknown>),
        ),
      ),
    );
  } catch (e) {
    if (isMongoUnavailableError(e)) {
      return errorResponse(MONGO_UNAVAILABLE_MESSAGE, 503);
    }
    return errorResponse('Помилка завантаження', 500, e);
  }
}

/**
 * Backward-compatible public POST.
 * Old cached clients may still hit /api/admin/leads — keep working.
 * Auth is skipped for this method in middleware.
 */
export async function POST(req: Request) {
  try {
    return await createPublicLead(req);
  } catch (e) {
    if (isMongoUnavailableError(e)) {
      return errorResponse(MONGO_UNAVAILABLE_MESSAGE, 503);
    }
    return errorResponse('Внутрішня помилка сервера при створенні', 500, e);
  }
}

export async function PATCH(req: Request) {
  try {
    await connectToDatabase();
    const body = await req.json();
    const parsed = patchLeadSchema.safeParse(body);
    if (!parsed.success) {
      return errorResponse('ID та статус обов’язкові', 400);
    }

    const { id, status } = parsed.data;
    if (status === 'Конвертовано') {
      return errorResponse(
        'Прийняти заявку можна лише через оформлення запису.',
        409,
      );
    }

    const updated = await Lead.findOneAndUpdate(
      { _id: id, status: { $ne: 'Конвертовано' } },
      { status },
      { returnDocument: 'after', runValidators: true },
    );

    if (!updated) {
      const existing = await Lead.findById(id).lean();
      if (!existing) return errorResponse('Заявку не знайдено', 404);
      return errorResponse('Прийняту заявку не можна змінити.', 409);
    }
    if (status === 'Відмова') {
      await resolveNotifyIncident(id);
    }
    const fresh = await Lead.findById(id).lean();
    return NextResponse.json(
      sanitizeLeadForAdmin((fresh || updated.toObject()) as Record<string, unknown>),
    );
  } catch (e) {
    return errorResponse('Помилка оновлення', 500, e);
  }
}

export async function DELETE(req: Request) {
  try {
    await connectToDatabase();
    const { searchParams } = new URL(req.url);
    const idResult = objectIdSchema.safeParse(searchParams.get('id'));
    if (!idResult.success) return errorResponse('ID обов’язковий', 400);

    const deleted = await Lead.findOneAndDelete({
      _id: idResult.data,
      status: { $ne: 'Конвертовано' },
    });
    if (!deleted) {
      const existing = await Lead.findById(idResult.data).lean();
      if (!existing) return errorResponse('Заявку не знайдено', 404);
      return errorResponse('Прийняту заявку не можна видалити.', 409);
    }
    await resolveNotifyIncident(idResult.data);

    return NextResponse.json({ success: true });
  } catch (e) {
    return errorResponse('Помилка видалення', 500, e);
  }
}
