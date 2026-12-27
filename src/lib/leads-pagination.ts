import mongoose from 'mongoose';

export const LEADS_PAGE_DEFAULT = 30;
export const LEADS_PAGE_MAX = 100;

export const OPEN_LEADS_FILTER = {
  $or: [
    { status: { $in: ['Новий', 'В роботі'] } },
    { status: { $exists: false } },
    { status: null },
  ],
};

export const OPEN_LEADS_SORT = { createdAt: -1, _id: -1 } as const;

export type LeadsCursor = {
  createdAt: Date | null;
  id: string;
};

const OBJECT_ID_RE = /^[a-f\d]{24}$/i;

export function parseLeadsLimit(raw: string | null): number | null {
  if (raw == null || raw === '') return LEADS_PAGE_DEFAULT;
  if (!/^[0-9]+$/.test(raw)) return null;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > LEADS_PAGE_MAX) {
    return null;
  }
  return value;
}

function createdAtIso(value: unknown): string | null {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString();
  }
  if (typeof value === 'string' && value) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return null;
}

export function encodeLeadsCursor(doc: {
  _id: unknown;
  createdAt?: unknown;
}): string {
  const payload = {
    t: createdAtIso(doc.createdAt),
    id: String(doc._id),
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodeLeadsCursor(raw: string): LeadsCursor | null {
  if (!raw || raw.length > 512) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(raw, 'base64url').toString('utf8'),
    ) as { t?: unknown; id?: unknown };
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.id !== 'string' || !OBJECT_ID_RE.test(parsed.id)) {
      return null;
    }
    if (parsed.t === null) {
      return { createdAt: null, id: parsed.id };
    }
    if (typeof parsed.t !== 'string') return null;
    const createdAt = new Date(parsed.t);
    if (Number.isNaN(createdAt.getTime())) return null;
    return { createdAt, id: parsed.id };
  } catch {
    return null;
  }
}

export function leadsCursorFilter(cursor: LeadsCursor): Record<string, unknown> {
  const id = new mongoose.Types.ObjectId(cursor.id);
  if (cursor.createdAt) {
    return {
      $or: [
        { createdAt: { $lt: cursor.createdAt } },
        { createdAt: cursor.createdAt, _id: { $lt: id } },
        { createdAt: null },
        { createdAt: { $exists: false } },
      ],
    };
  }
  return {
    $and: [
      {
        $or: [{ createdAt: null }, { createdAt: { $exists: false } }],
      },
      { _id: { $lt: id } },
    ],
  };
}

export function openLeadsQuery(
  cursor: LeadsCursor | null,
): Record<string, unknown> {
  if (!cursor) return OPEN_LEADS_FILTER;
  return {
    $and: [OPEN_LEADS_FILTER, leadsCursorFilter(cursor)],
  };
}
