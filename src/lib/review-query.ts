import mongoose from 'mongoose';

export type ReviewCursorKey =
  | {
      kind: 'legacy';
      legacyKind: 'date' | 'string' | 'none';
      createdAt: Date | string | null | undefined;
      _id: mongoose.Types.ObjectId;
    }
  | { kind: 'opaque'; createdAt: unknown; _id: mongoose.Types.ObjectId }
  | { kind: 'anchor'; _id: mongoose.Types.ObjectId }
  | { kind: 'array'; _id: mongoose.Types.ObjectId };

export function notArrayExpr(): Record<string, unknown> {
  return { $expr: { $not: { $isArray: '$createdAt' } } };
}

function exprOp(reverse: boolean): '$lt' | '$gt' {
  return reverse ? '$gt' : '$lt';
}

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

export function undatedScalarContinuation(
  id: mongoose.Types.ObjectId,
  reverse: boolean,
): Record<string, unknown> {
  const op = exprOp(reverse);
  const minKey = { $literal: new mongoose.mongo.BSON.MinKey() };
  const nullLit = { $literal: null };
  const tail = reverse
    ? {
        $expr: { $and: [{ $gt: ['$createdAt', nullLit] }, { $not: [{ $isArray: '$createdAt' }] }] },
      }
    : {
        $expr: {
          $and: [{ $lte: ['$createdAt', minKey] }, { $not: [{ $isArray: '$createdAt' }] }],
        },
      };
  return {
    $or: [{ $and: [{ createdAt: null, _id: { [op]: id } }, notArrayExpr()] }, tail],
  };
}

export function scalarStreamFilter(
  base: Record<string, unknown>,
  cursor: ReviewCursorKey | null,
  reverse: boolean,
): Record<string, unknown> {
  const clauses: Record<string, unknown>[] = [base, notArrayExpr()];
  if (!cursor || cursor.kind === 'array' || cursor.kind === 'anchor') {
    return { $and: clauses };
  }
  if (cursor.kind === 'legacy' && cursor.legacyKind === 'none') {
    clauses.push(undatedScalarContinuation(cursor._id, reverse));
    return { $and: clauses };
  }
  const value = cursor.kind === 'legacy' ? cursor.createdAt : cursor.createdAt;
  clauses.push(scalarValueContinuation(value, cursor._id, reverse));
  return { $and: clauses };
}

/**
 * In `$expr` every array sorts above `{}` and below the empty BinData.
 * MongoDB turns this range into index bounds only while the `createdAt`
 * index is not multikey, so a collection without arrays is answered from
 * the index. Once an array exists the bounds are dropped and all arrays match.
 */
function arrayMatchExpr(): Record<string, unknown> {
  const lowestBinary = new mongoose.mongo.BSON.Binary(Buffer.alloc(0), 0);
  return {
    $expr: {
      $and: [
        { $gte: ['$createdAt', { $literal: {} }] },
        { $lt: ['$createdAt', { $literal: lowestBinary }] },
        { $isArray: '$createdAt' },
      ],
    },
  };
}

/** Whether an index lets `arrayPhaseFilter` skip a collection scan. */
export function boundsArrayLookup(index: Record<string, unknown>): boolean {
  if (index.hidden || index.sparse || index.partialFilterExpression || index.collation) {
    return false;
  }
  const keys = Object.entries((index.key ?? {}) as Record<string, unknown>);
  const ordered = (entry: [string, unknown] | undefined, field: string) =>
    entry?.[0] === field && (entry[1] === 1 || entry[1] === -1);
  return ordered(keys[0], 'createdAt') || (ordered(keys[0], 'isApproved') && ordered(keys[1], 'createdAt'));
}

/**
 * Reverse order in one pass: arrays by `_id`, then scalars by `{ createdAt, _id }`.
 * Used when no index can bound the array lookup, so the collection is scanned once.
 */
export function reverseScanPipeline(
  base: Record<string, unknown>,
  afterArrayId: mongoose.Types.ObjectId | null,
  limit: number,
  projection: Record<string, 0 | 1>,
): Record<string, unknown>[] {
  const isArray = { $isArray: '$createdAt' };
  const match = afterArrayId
    ? { $and: [base, { $or: [notArrayExpr(), { _id: { $gt: afterArrayId } }] }] }
    : base;
  return [
    { $match: match },
    {
      $addFields: {
        _reviewArray: isArray,
        _reviewKey: { $cond: [isArray, null, '$createdAt'] },
      },
    },
    { $sort: { _reviewArray: -1, _reviewKey: 1, _id: 1 } },
    { $limit: limit },
    { $project: projection },
  ];
}

export function arrayPhaseFilter(
  base: Record<string, unknown>,
  cursor: ReviewCursorKey | null,
  reverse: boolean,
): Record<string, unknown> {
  const op = exprOp(reverse);
  const typeMatch = arrayMatchExpr();
  if (cursor?.kind === 'array') {
    return { $and: [base, typeMatch, { _id: { [op]: cursor._id } }] };
  }
  return { $and: [base, typeMatch] };
}

const LEGACY_JSON_MAX = 2_048;

export function classifyLegacyCursorKind(
  createdAt: unknown,
): 'date' | 'string' | 'none' | 'opaque' {
  if (createdAt === undefined || createdAt === null) return 'none';
  if (createdAt instanceof Date) return Number.isNaN(createdAt.getTime()) ? 'opaque' : 'date';
  if (typeof createdAt === 'string') return 'string';
  if (Array.isArray(createdAt)) return 'opaque';
  return 'opaque';
}

export function legacyTokenTooLong(
  admin: boolean,
  reverse: boolean,
  kind: string,
  value: string | null,
  id: string,
): boolean {
  const token = Buffer.from(
    JSON.stringify([admin, reverse, kind, value, id]),
  ).toString('base64url');
  return token.length > LEGACY_JSON_MAX || !/^[A-Za-z0-9_-]+$/.test(token);
}