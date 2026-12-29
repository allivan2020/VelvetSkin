import mongoose from 'mongoose';

const BSON = mongoose.mongo.BSON;

export type ReviewCursorKey = {
  kind: 'legacy';
  legacyKind: 'date' | 'string' | 'none';
  createdAt: Date | string | null | undefined;
  _id: mongoose.Types.ObjectId;
} | {
  kind: 'opaque';
  createdAt: unknown;
  _id: mongoose.Types.ObjectId;
} | {
  kind: 'array';
  _id: mongoose.Types.ObjectId;
};

export function notArrayExpr(): Record<string, unknown> {
  return { $expr: { $not: { $isArray: '$createdAt' } } };
}

function exprOp(reverse: boolean): '$lt' | '$gt' {
  return reverse ? '$gt' : '$lt';
}

/** Continuation within non-array scalar stream (not undated-only cursor). */
export function scalarValueContinuation(
  value: unknown,
  id: mongoose.Types.ObjectId,
  reverse: boolean,
): Record<string, unknown> {
  const op = exprOp(reverse);
  const literal = { $literal: value };
  return {
    $or: [
      {
        $expr: {
          $and: [{ [op]: ['$createdAt', literal] }, { $not: [{ $isArray: '$createdAt' }] }],
        },
      },
      {
        $expr: { $and: [{ $eq: ['$createdAt', literal] }, { $not: [{ $isArray: '$createdAt' }] }] },
        _id: { [op]: id },
      },
    ],
  };
}

/** Legacy `none` cursor: null/missing scalar bucket + BSON values below/above null. */
export function undatedScalarContinuation(
  id: mongoose.Types.ObjectId,
  reverse: boolean,
): Record<string, unknown> {
  const op = exprOp(reverse);
  const minKey = { $literal: new BSON.MinKey() };
  const nullLit = { $literal: null };
  const tail = reverse
    ? { $expr: { $and: [{ $gt: ['$createdAt', nullLit] }, { $not: [{ $isArray: '$createdAt' }] }] } }
    : { $expr: { $and: [{ $lte: ['$createdAt', minKey] }, { $not: [{ $isArray: '$createdAt' }] }] } };
  return {
    $or: [
      {
        $and: [
          { $or: [{ createdAt: null }, { createdAt: { $exists: false } }] },
          { _id: { [op]: id } },
          notArrayExpr(),
        ],
      },
      tail,
    ],
  };
}

export function scalarStreamFilter(
  base: Record<string, unknown>,
  cursor: ReviewCursorKey | null,
  reverse: boolean,
): Record<string, unknown> {
  const clauses: Record<string, unknown>[] = [base, notArrayExpr()];
  if (!cursor || cursor.kind === 'array') {
    return { $and: clauses };
  }
  if (cursor.kind === 'legacy' && cursor.legacyKind === 'none') {
    clauses.push(undatedScalarContinuation(cursor._id, reverse));
    return { $and: clauses };
  }
  const value =
    cursor.kind === 'legacy'
      ? cursor.createdAt
      : cursor.createdAt;
  clauses.push(scalarValueContinuation(value, cursor._id, reverse));
  return { $and: clauses };
}

/** Array phase after scalar stream; stable {_id} order matching sort direction. */
export function arrayPhaseFilter(
  base: Record<string, unknown>,
  cursor: ReviewCursorKey | null,
  reverse: boolean,
): Record<string, unknown> {
  const op = exprOp(reverse);
  const typeMatch = { createdAt: { $type: 'array' } };
  if (cursor?.kind === 'array') {
    return { $and: [base, typeMatch, { _id: { [op]: cursor._id } }] };
  }
  return { $and: [base, typeMatch] };
}

export function classifyLegacyCursorKind(
  createdAt: unknown,
): 'date' | 'string' | 'none' | 'opaque' {
  if (createdAt === undefined || createdAt === null) return 'none';
  if (createdAt instanceof Date) return Number.isNaN(createdAt.getTime()) ? 'opaque' : 'date';
  if (typeof createdAt === 'string') return 'string';
  if (Array.isArray(createdAt)) return 'opaque';
  return 'opaque';
}

/** Expected full walk order: native scalar sort, then arrays by _id. */
export async function expectedReviewWalkIds(
  col: mongoose.mongo.Collection,
  filter: Record<string, unknown>,
  reverse: boolean,
): Promise<string[]> {
  const order = reverse ? 1 : -1;
  const scalar = await col
    .find({ $and: [filter, { $expr: { $not: { $isArray: '$createdAt' } } }] })
    .sort({ createdAt: order, _id: order })
    .toArray();
  const arrays = await col
    .find({ $and: [filter, { $expr: { $isArray: '$createdAt' } }] })
    .sort({ _id: order })
    .toArray();
  return [...scalar, ...arrays].map((d) => String(d._id));
}