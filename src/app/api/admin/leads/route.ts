import { NextResponse } from 'next/server';
import mongoose from 'mongoose';
import connectToDatabase, { MongoUnavailableError } from '@/lib/mongodb';
import {
  CRM_READ_BUDGET_MS,
  findCollectionWithAbort,
  remainingBudget,
} from '@/lib/mongo-abort';
import { serializeLeadForAdmin } from '@/lib/crm-serialize';
import Lead from '@/models/Lead';
import { errorResponse } from '@/lib/api-helpers';
import { resolveNotifyIncident, sanitizeLeadForAdmin } from '@/lib/lead-notify';
import {
  decodeLeadsCursor,
  encodeLeadsCursor,
  nextLeadsPhase,
  OPEN_LEADS_SORT,
  openLeadsPhaseQuery,
  parseLeadsLimit,
  startLeadsPhase,
  type LeadsCursorKind,
} from '@/lib/leads-pagination';
import { isOpenAdminLeadStatus } from '@/lib/leads-list-state';
import { objectIdSchema, patchLeadSchema } from '@/lib/validation';
import { createPublicLead } from '@/lib/create-lead';
import {
  isMongoUnavailableError,
  MONGO_UNAVAILABLE_MESSAGE,
} from '@/lib/mongo-unavailable';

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
        Lead.collection.name,
        { _id: new mongoose.Types.ObjectId(idResult.data) },
        { limit: 1 },
      );
      const doc = rows[0] as Record<string, unknown> | undefined;
      if (!doc) return errorResponse('Заявку не знайдено', 404);
      const lead = sanitizeLeadForAdmin(serializeLeadForAdmin(doc));
      return NextResponse.json({
        lead,
        open: isOpenAdminLeadStatus(doc.status),
      });
    }

    const limit = parseLeadsLimit(searchParams.get('limit'));
    if (limit == null) {
      return errorResponse('Невірний ліміт', 400);
    }

    const cursorRaw = searchParams.get('cursor');
    const cursor = cursorRaw ? decodeLeadsCursor(cursorRaw) : null;
    if (cursorRaw && !cursor) {
      return errorResponse('Невірний курсор', 400);
    }

    await connectToDatabase();
    const deadline = Date.now() + CRM_READ_BUDGET_MS;
    const rows: Record<string, unknown>[] = [];
    let phase: LeadsCursorKind | null = startLeadsPhase(cursor);
    let phaseCursor = cursor;
    while (phase && rows.length < limit + 1) {
      const timeoutMs = remainingBudget(deadline);
      if (timeoutMs <= 0) {
        throw new MongoUnavailableError('MongoDB operation timed out');
      }
      const batch = await findCollectionWithAbort(
        Lead.collection.name,
        openLeadsPhaseQuery(phase, phaseCursor),
        {
          sort: { ...OPEN_LEADS_SORT },
          limit: limit + 1 - rows.length,
          timeoutMs,
        },
      );
      rows.push(...(batch as Record<string, unknown>[]));
      phase = nextLeadsPhase(phase);
      phaseCursor = null;
    }
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1] as
      | { _id: unknown; createdAt?: unknown }
      | undefined;

    return NextResponse.json({
      leads: page.map((lead) =>
        sanitizeLeadForAdmin(
          serializeLeadForAdmin(lead as Record<string, unknown>),
        ),
      ),
      nextCursor: hasMore && last ? encodeLeadsCursor(last) : null,
      hasMore,
    });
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
