import mongoose from 'mongoose';
import {
  decodeOpaqueReviewCursor,
  encodeArrayPhaseCursor,
  encodeOpaqueReviewCursor,
  type OpaqueReviewCursorPayload,
} from '@/lib/review-cursor-crypto';
import { classifyLegacyCursorKind, type ReviewCursorKey } from '@/lib/review-query';

const objectId = /^[a-f0-9]{24}$/;
const LEGACY_TOKEN_RE = /^[A-Za-z0-9_-]{1,2048}$/;

export function encodeReviewCursor(
  row: { _id: mongoose.Types.ObjectId; createdAt?: unknown },
  admin: boolean,
  reverse = false,
): string | null {
  const id = row._id;
  const createdAt = row.createdAt;
  if (Array.isArray(createdAt)) {
    return encodeArrayPhaseCursor(admin, reverse, id);
  }
  const kind = classifyLegacyCursorKind(createdAt);
  if (kind === 'date') {
    const value = createdAt as Date;
    const iso = value.toISOString();
    const token = Buffer.from(
      JSON.stringify([admin, reverse, 'date', iso, String(id)]),
    ).toString('base64url');
    return LEGACY_TOKEN_RE.test(token) ? token : null;
  }
  if (kind === 'string') {
    const token = Buffer.from(
      JSON.stringify([admin, reverse, 'string', createdAt, String(id)]),
    ).toString('base64url');
    return LEGACY_TOKEN_RE.test(token) ? token : null;
  }
  if (kind === 'none') {
    const token = Buffer.from(
      JSON.stringify([admin, reverse, 'none', null, String(id)]),
    ).toString('base64url');
    return LEGACY_TOKEN_RE.test(token) ? token : null;
  }
  return encodeOpaqueReviewCursor({
    admin,
    reverse,
    arrayPhase: false,
    _id: id,
    createdAt,
  });
}

function decodeLegacyCursor(
  token: string,
  admin: boolean,
  reverse: boolean,
): ReviewCursorKey | null {
  if (!LEGACY_TOKEN_RE.test(token) || token.startsWith('o.')) return null;
  try {
    const parsed = JSON.parse(Buffer.from(token, 'base64url').toString()) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 5) return null;
    const [a, r, kind, rawDate, id] = parsed;
    if (a !== admin || r !== reverse) return null;
    if (typeof id !== 'string' || !objectId.test(id)) return null;
    if (kind === 'none') {
      if (rawDate !== null) return null;
      const key: ReviewCursorKey = {
        kind: 'legacy',
        legacyKind: 'none',
        createdAt: undefined,
        _id: new mongoose.Types.ObjectId(id),
      };
      const row = { _id: key._id, createdAt: undefined };
      if (encodeReviewCursor(row, admin, reverse) !== token) return null;
      return key;
    }
    if (kind === 'date' || kind === 'string') {
      if (typeof rawDate !== 'string') return null;
      const createdAt =
        kind === 'date'
          ? (() => {
              const d = new Date(rawDate);
              return Number.isNaN(d.getTime()) || d.toISOString() !== rawDate ? null : d;
            })()
          : rawDate;
      if (kind === 'date' && !(createdAt instanceof Date)) return null;
      const key: ReviewCursorKey = {
        kind: 'legacy',
        legacyKind: kind,
        createdAt: createdAt as Date | string,
        _id: new mongoose.Types.ObjectId(id),
      };
      const row = {
        _id: key._id,
        createdAt: kind === 'date' ? (createdAt as Date) : rawDate,
      };
      if (encodeReviewCursor(row, admin, reverse) !== token) return null;
      return key;
    }
    return null;
  } catch {
    return null;
  }
}

function opaqueToKey(payload: OpaqueReviewCursorPayload): ReviewCursorKey {
  if (payload.arrayPhase) {
    return { kind: 'array', _id: payload._id };
  }
  return { kind: 'opaque', createdAt: payload.createdAt, _id: payload._id };
}

export function decodeReviewCursor(
  token: string,
  admin: boolean,
  reverse: boolean,
): ReviewCursorKey | null {
  if (token.startsWith('o.')) {
    const payload = decodeOpaqueReviewCursor(token, admin, reverse);
    return payload ? opaqueToKey(payload) : null;
  }
  return decodeLegacyCursor(token, admin, reverse);
}