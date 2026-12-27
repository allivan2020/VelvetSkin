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

export type LeadsCursorKind = 'date' | 'string' | 'undated';

export type LeadsCursor = {
  kind: LeadsCursorKind;
  createdAt: Date | null;
  createdAtRaw: string | null;
  id: string;
};

const OBJECT_ID_RE = /^[a-f\d]{24}$/i;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const CURSOR_KEYS = new Set(['t', 'id', 'k']);

export function parseLeadsLimit(raw: string | null): number | null {
  if (raw == null || raw === '') return LEADS_PAGE_DEFAULT;
  if (!/^[0-9]+$/.test(raw)) return null;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > LEADS_PAGE_MAX) {
    return null;
  }
  return value;
}

function parseIsoDate(value: string): Date | null {
  if (!ISO_DATE_RE.test(value)) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  if (parsed.toISOString() !== value) return null;
  return parsed;
}

function decodeBase64UrlStrict(raw: string): string | null {
  if (!raw || raw.length > 512 || !BASE64URL_RE.test(raw)) return null;
  try {
    const decoded = Buffer.from(raw, 'base64url');
    if (decoded.toString('base64url') !== raw) return null;
    return decoded.toString('utf8');
  } catch {
    return null;
  }
}

export function encodeLeadsCursor(doc: {
  _id: unknown;
  createdAt?: unknown;
}): string {
  const id = String(doc._id);
  let payload: { t: string | null; id: string; k?: 's' };
  if (doc.createdAt instanceof Date && !Number.isNaN(doc.createdAt.getTime())) {
    payload = { t: doc.createdAt.toISOString(), id };
  } else if (typeof doc.createdAt === 'string') {
    payload = { k: 's', t: doc.createdAt, id };
  } else {
    payload = { t: null, id };
  }
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodeLeadsCursor(raw: string): LeadsCursor | null {
  const text = decodeBase64UrlStrict(raw);
  if (text == null) return null;
  try {
    const parsed = JSON.parse(text) as {
      t?: unknown;
      id?: unknown;
      k?: unknown;
    };
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const keys = Object.keys(parsed);
    if (keys.some((key) => !CURSOR_KEYS.has(key))) return null;
    if (!Object.prototype.hasOwnProperty.call(parsed, 't')) return null;
    if (!Object.prototype.hasOwnProperty.call(parsed, 'id')) return null;
    if (typeof parsed.id !== 'string' || !OBJECT_ID_RE.test(parsed.id)) {
      return null;
    }
    if (parsed.k !== undefined) {
      if (parsed.k !== 's' || typeof parsed.t !== 'string') return null;
      return {
        kind: 'string',
        createdAt: null,
        createdAtRaw: parsed.t,
        id: parsed.id,
      };
    }
    if (parsed.t === null) {
      return {
        kind: 'undated',
        createdAt: null,
        createdAtRaw: null,
        id: parsed.id,
      };
    }
    if (typeof parsed.t !== 'string') return null;
    const createdAt = parseIsoDate(parsed.t);
    if (!createdAt) return null;
    return {
      kind: 'date',
      createdAt,
      createdAtRaw: parsed.t,
      id: parsed.id,
    };
  } catch {
    return null;
  }
}

export function startLeadsPhase(cursor: LeadsCursor | null): LeadsCursorKind {
  return cursor?.kind ?? 'date';
}

export function nextLeadsPhase(
  phase: LeadsCursorKind,
): LeadsCursorKind | null {
  if (phase === 'date') return 'string';
  if (phase === 'string') return 'undated';
  return null;
}

export function leadsPhaseFilter(
  phase: LeadsCursorKind,
  cursor: LeadsCursor | null,
): Record<string, unknown> {
  const id =
    cursor && cursor.kind === phase
      ? new mongoose.Types.ObjectId(cursor.id)
      : null;

  if (phase === 'date') {
    const typeFilter = { createdAt: { $type: 'date' } };
    if (!cursor || cursor.kind !== 'date' || !cursor.createdAt || !id) {
      return typeFilter;
    }
    return {
      $and: [
        typeFilter,
        {
          $or: [
            { createdAt: { $lt: cursor.createdAt } },
            { createdAt: cursor.createdAt, _id: { $lt: id } },
          ],
        },
      ],
    };
  }

  if (phase === 'string') {
    const typeFilter = { createdAt: { $type: 'string' } };
    if (!cursor || cursor.kind !== 'string' || cursor.createdAtRaw == null || !id) {
      return typeFilter;
    }
    return {
      $and: [
        typeFilter,
        {
          $or: [
            { createdAt: { $lt: cursor.createdAtRaw } },
            { createdAt: cursor.createdAtRaw, _id: { $lt: id } },
          ],
        },
      ],
    };
  }

  if (!cursor || cursor.kind !== 'undated' || !id) {
    return { createdAt: null };
  }
  return {
    createdAt: null,
    _id: { $lt: id },
  };
}

export function openLeadsPhaseQuery(
  phase: LeadsCursorKind,
  cursor: LeadsCursor | null,
): Record<string, unknown> {
  return {
    $and: [OPEN_LEADS_FILTER, leadsPhaseFilter(phase, cursor)],
  };
}

export function leadsCursorFilter(cursor: LeadsCursor): Record<string, unknown> {
  return leadsPhaseFilter(cursor.kind, cursor);
}

export function openLeadsQuery(
  cursor: LeadsCursor | null,
): Record<string, unknown> {
  if (!cursor) return OPEN_LEADS_FILTER;
  return {
    $and: [OPEN_LEADS_FILTER, leadsCursorFilter(cursor)],
  };
}
