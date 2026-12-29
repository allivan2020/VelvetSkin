import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import mongoose from 'mongoose';

const DOMAIN = 'velvet-review-cursor-v1';
const VERSION = 1;
const FLAG_ARRAY = 4;
const FLAG_ANCHOR = 8;
export const MAX_OPAQUE_BSON_BYTES = 3_072;

const BSON_OPTS = {
  promoteLongs: false,
  promoteValues: false,
  promoteBuffers: false,
  bsonRegExp: true,
} as Record<string, boolean>;

export type OpaqueReviewCursorPayload = {
  admin: boolean;
  reverse: boolean;
  arrayPhase: boolean;
  anchorOnly: boolean;
  _id: mongoose.Types.ObjectId;
  createdAt?: unknown;
};

function deriveKey(): Buffer {
  const material = process.env.MONGODB_URI;
  if (!material) throw new Error('MONGODB_URI required for review cursors');
  return createHmac('sha256', DOMAIN).update(material).digest();
}

function canonicalBase64Url(buf: Buffer): string {
  const encoded = buf.toString('base64url');
  if (Buffer.from(encoded, 'base64url').toString('base64url') !== encoded) {
    throw new Error('non-canonical base64url');
  }
  return encoded;
}

export function serializeCreatedAt(value: unknown): Buffer {
  const BSON = mongoose.mongo.BSON;
  const ser = BSON.serialize({ createdAt: value }, BSON_OPTS);
  return Buffer.isBuffer(ser) ? ser : Buffer.from(ser);
}

function packPayload(payload: OpaqueReviewCursorPayload): Buffer {
  const idBuf = Buffer.from(payload._id.id);
  let flags = (payload.admin ? 1 : 0) | (payload.reverse ? 2 : 0);
  if (payload.arrayPhase) flags |= FLAG_ARRAY;
  if (payload.anchorOnly) flags |= FLAG_ANCHOR;

  let createdBytes = Buffer.alloc(0);
  if (payload.arrayPhase) {
    // no BSON body
  } else if (payload.anchorOnly) {
    // id-only fallback: re-read createdAt from DB when paging
  } else {
    createdBytes = Buffer.from(serializeCreatedAt(payload.createdAt));
    if (createdBytes.length > MAX_OPAQUE_BSON_BYTES) {
      throw new Error('cursor payload too large');
    }
  }

  const buf = Buffer.alloc(3 + 12 + 2 + createdBytes.length);
  let o = 0;
  buf[o++] = VERSION;
  buf[o++] = flags;
  buf[o++] = 0;
  idBuf.copy(buf, o);
  o += 12;
  buf.writeUInt16BE(createdBytes.length, o);
  o += 2;
  Buffer.from(createdBytes).copy(buf, o);
  return buf;
}

function unpackPayload(buf: Buffer): OpaqueReviewCursorPayload | null {
  if (buf.length < 3 + 12 + 2 || buf[0] !== VERSION) return null;
  const flags = buf[1];
  const admin = (flags & 1) !== 0;
  const reverse = (flags & 2) !== 0;
  const arrayPhase = (flags & FLAG_ARRAY) !== 0;
  const anchorOnly = (flags & FLAG_ANCHOR) !== 0;
  const id = new mongoose.Types.ObjectId(buf.subarray(3, 15));
  const len = buf.readUInt16BE(15);
  const rest = Buffer.from(buf.subarray(17));
  if (rest.length !== len || len > MAX_OPAQUE_BSON_BYTES) return null;
  if (arrayPhase && (anchorOnly || len !== 0)) return null;
  if (anchorOnly && len !== 0) return null;

  const BSON = mongoose.mongo.BSON;
  let createdAt: unknown;
  if (!arrayPhase && !anchorOnly) {
    if (len === 0) return null;
    try {
      const doc = BSON.deserialize(rest, BSON_OPTS) as { createdAt?: unknown };
      if (!Object.prototype.hasOwnProperty.call(doc, 'createdAt')) return null;
      createdAt = doc.createdAt;
    } catch {
      return null;
    }
  }
  return { admin, reverse, arrayPhase, anchorOnly, _id: id, createdAt };
}

export function encodeOpaqueReviewCursor(payload: OpaqueReviewCursorPayload): string | null {
  try {
    const plain = packPayload(payload);
    const key = deriveKey();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
    const tag = cipher.getAuthTag();
    const raw = canonicalBase64Url(Buffer.concat([iv, tag, enc]));
    return `o.${raw}`;
  } catch {
    return null;
  }
}

export function decodeOpaqueReviewCursor(
  token: string,
  admin: boolean,
  reverse: boolean,
): OpaqueReviewCursorPayload | null {
  if (!token.startsWith('o.')) return null;
  const raw = token.slice(2);
  if (!/^[A-Za-z0-9_-]+$/.test(raw) || raw.length > 8192) return null;
  if (Buffer.from(raw, 'base64url').toString('base64url') !== raw) return null;
  try {
    const blob = Buffer.from(raw, 'base64url');
    if (blob.length < 12 + 16 + 1) return null;
    const iv = blob.subarray(0, 12);
    const tag = blob.subarray(12, 28);
    const enc = blob.subarray(28);
    const key = deriveKey();
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(enc), decipher.final()]);
    const payload = unpackPayload(plain);
    if (!payload || payload.admin !== admin || payload.reverse !== reverse) return null;
    return payload;
  } catch {
    return null;
  }
}

export function encodeArrayPhaseCursor(
  admin: boolean,
  reverse: boolean,
  _id: mongoose.Types.ObjectId,
): string | null {
  return encodeOpaqueReviewCursor({
    admin,
    reverse,
    arrayPhase: true,
    anchorOnly: false,
    _id,
  });
}

export function encodeAnchorReviewCursor(
  admin: boolean,
  reverse: boolean,
  _id: mongoose.Types.ObjectId,
): string | null {
  return encodeOpaqueReviewCursor({
    admin,
    reverse,
    arrayPhase: false,
    anchorOnly: true,
    _id,
  });
}

export const reviewCursorBsonOptions = {
  promoteLongs: false,
  promoteValues: false,
  promoteBuffers: false,
  bsonRegExp: true,
};