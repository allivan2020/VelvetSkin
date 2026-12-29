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

export function arrayPhaseFilter(
  base: Record<string, unknown>,
  cursor: ReviewCursorKey | null,
  reverse: boolean,
): Record<string, unknown> {
  const op = exprOp(reverse);
  const typeMatch = { $expr: { $isArray: '$createdAt' } };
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