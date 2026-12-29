import mongoose from 'mongoose';
import { BSON } from 'mongodb';

/** MongoDB native sort bands for createdAt desc (regex highest … undated lowest). */
export const REVIEW_CREATED_AT_PHASES_DESC = [
  'regex',
  'timestamp',
  'date',
  'bool',
  'objectId',
  'binData',
  'object',
  'string',
  'numeric',
  'array',
  'undated',
] as const;

export type ReviewCreatedAtPhase = (typeof REVIEW_CREATED_AT_PHASES_DESC)[number];

export type ReviewCursorPayload = {
  phase: ReviewCreatedAtPhase;
  value: unknown;
  _id: mongoose.Types.ObjectId;
};

const objectIdRe = /^[a-f0-9]{24}$/;

const BSON_TYPE_BY_PHASE: Record<Exclude<ReviewCreatedAtPhase, 'numeric' | 'undated'>, string> = {
  regex: 'regex',
  timestamp: 'timestamp',
  date: 'date',
  bool: 'bool',
  objectId: 'objectId',
  binData: 'binData',
  object: 'object',
  string: 'string',
  array: 'array',
};

function typeFilter(phase: ReviewCreatedAtPhase): Record<string, unknown> {
  if (phase === 'numeric') {
    return {
      $expr: {
        $in: [{ $type: '$createdAt' }, ['int', 'double', 'long', 'decimal']],
      },
    };
  }
  if (phase === 'undated') {
    return {
      $or: [
        { createdAt: { $exists: false } },
        { $expr: { $eq: [{ $type: '$createdAt' }, 'null'] } },
      ],
    };
  }
  const bsonType = BSON_TYPE_BY_PHASE[phase];
  return { $expr: { $eq: [{ $type: '$createdAt' }, bsonType] } };
}

export function reviewPhases(reverse: boolean): ReviewCreatedAtPhase[] {
  return reverse
    ? [...REVIEW_CREATED_AT_PHASES_DESC].reverse()
    : [...REVIEW_CREATED_AT_PHASES_DESC];
}

export function startReviewPhase(
  cursor: ReviewCursorPayload | null,
  reverse: boolean,
): ReviewCreatedAtPhase | null {
  const list = reviewPhases(reverse);
  return cursor?.phase ?? list[0] ?? null;
}

export function nextReviewPhase(
  phase: ReviewCreatedAtPhase,
  reverse: boolean,
): ReviewCreatedAtPhase | null {
  const list = reviewPhases(reverse);
  const i = list.indexOf(phase);
  return i >= 0 && i < list.length - 1 ? list[i + 1]! : null;
}

export function classifyReviewCreatedAt(value: unknown): {
  phase: ReviewCreatedAtPhase;
  value: unknown;
} {
  if (value === undefined || value === null) return { phase: 'undated', value: null };
  if (value instanceof Date) return { phase: 'date', value };
  if (typeof value === 'string') return { phase: 'string', value };
  if (typeof value === 'number') return { phase: 'numeric', value };
  if (typeof value === 'boolean') return { phase: 'bool', value };
  if (value instanceof mongoose.Types.ObjectId) return { phase: 'objectId', value };
  if (BSON.Long.isLong(value)) return { phase: 'numeric', value };
  if (value instanceof BSON.Decimal128) return { phase: 'numeric', value };
  if (value instanceof BSON.Binary) return { phase: 'binData', value };
  if (value instanceof BSON.Timestamp) return { phase: 'timestamp', value };
  if (value instanceof RegExp || value instanceof BSON.BSONRegExp) {
    return { phase: 'regex', value };
  }
  if (Array.isArray(value)) return { phase: 'array', value };
  if (typeof value === 'object') return { phase: 'object', value };
  return { phase: 'object', value };
}

function tieOnlyFilter(
  phase: ReviewCreatedAtPhase,
  id: mongoose.Types.ObjectId,
  op: '$lt' | '$gt',
): Record<string, unknown> {
  return { $and: [typeFilter(phase), { _id: { [op]: id } }] };
}

export function reviewPhaseFilter(
  phase: ReviewCreatedAtPhase,
  cursor: ReviewCursorPayload | null,
  reverse: boolean,
): Record<string, unknown> {
  const op = reverse ? '$gt' : '$lt';
  if (!cursor || cursor.phase !== phase) return typeFilter(phase);

  if (phase === 'undated') {
    return tieOnlyFilter(phase, cursor._id, op);
  }

  const value = cursor.value;
  return {
    $and: [
      typeFilter(phase),
      {
        $or: [
          { createdAt: { [op]: value } },
          { createdAt: value, _id: { [op]: cursor._id } },
        ],
      },
    ],
  };
}

/** JSON-safe cursor value; round-trips through decodeReviewCursorValue. */
export function encodeReviewCursorValue(
  phase: ReviewCreatedAtPhase,
  value: unknown,
): unknown {
  switch (phase) {
    case 'undated':
      return null;
    case 'date':
      return value instanceof Date ? value.toISOString() : null;
    case 'string':
      return typeof value === 'string' ? value : null;
    case 'numeric':
      if (typeof value === 'number' && Number.isFinite(value)) return { k: 'n', v: value };
      if (BSON.Long.isLong(value)) return { k: 'l', v: value.toString() };
      if (value instanceof BSON.Decimal128) return { k: 'd', v: value.toString() };
      return null;
    case 'bool':
      return typeof value === 'boolean' ? value : null;
    case 'objectId':
      return value instanceof mongoose.Types.ObjectId ? value.toHexString() : null;
    case 'binData':
      return value instanceof BSON.Binary
        ? { b: value.toString('base64'), sub: value.sub_type }
        : null;
    case 'timestamp':
      return value instanceof BSON.Timestamp ? { t: value.high, i: value.low } : null;
    case 'regex': {
      if (value instanceof RegExp) return { p: value.source, o: value.flags };
      if (value instanceof BSON.BSONRegExp) return { p: value.pattern, o: value.options };
      return null;
    }
    case 'object':
    case 'array':
      return BSON.EJSON.serialize(value);
    default:
      return null;
  }
}

export function decodeReviewCursorValue(
  phase: ReviewCreatedAtPhase,
  raw: unknown,
): unknown | undefined {
  if (phase === 'undated') {
    return raw === null ? null : undefined;
  }
  if (raw === null || raw === undefined) return undefined;
  switch (phase) {
    case 'date': {
      if (typeof raw !== 'string') return undefined;
      const d = new Date(raw);
      return Number.isNaN(d.getTime()) || d.toISOString() !== raw ? undefined : d;
    }
    case 'string':
      return typeof raw === 'string' ? raw : undefined;
    case 'numeric': {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
      const n = raw as { k?: unknown; v?: unknown };
      if (n.k === 'n' && typeof n.v === 'number' && Number.isFinite(n.v)) return n.v;
      if (n.k === 'l' && typeof n.v === 'string') return BSON.Long.fromString(n.v);
      if (n.k === 'd' && typeof n.v === 'string') return BSON.Decimal128.fromString(n.v);
      return undefined;
    }
    case 'bool':
      return typeof raw === 'boolean' ? raw : undefined;
    case 'objectId':
      return typeof raw === 'string' && objectIdRe.test(raw)
        ? new mongoose.Types.ObjectId(raw)
        : undefined;
    case 'binData': {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
      const b = raw as { b?: unknown; sub?: unknown };
      if (typeof b.b !== 'string') return undefined;
      return new BSON.Binary(Buffer.from(b.b, 'base64'), typeof b.sub === 'number' ? b.sub : 0);
    }
    case 'timestamp': {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
      const t = raw as { t?: unknown; i?: unknown };
      if (typeof t.t !== 'number' || typeof t.i !== 'number') return undefined;
      return new BSON.Timestamp({ t: t.t, i: t.i });
    }
    case 'regex': {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
      const r = raw as { p?: unknown; o?: unknown };
      if (typeof r.p !== 'string' || typeof r.o !== 'string') return undefined;
      return new RegExp(r.p, r.o);
    }
    case 'object':
    case 'array':
      try {
        return BSON.EJSON.deserialize(raw);
      } catch {
        return undefined;
      }
    default:
      return undefined;
  }
}

export function reviewCursorFromRow(row: {
  _id: unknown;
  createdAt?: unknown;
}): ReviewCursorPayload {
  const id =
    row._id instanceof mongoose.Types.ObjectId
      ? row._id
      : new mongoose.Types.ObjectId(String(row._id));
  const { phase, value } = classifyReviewCreatedAt(row.createdAt);
  return { phase, value, _id: id };
}