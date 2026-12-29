import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import mongoose from 'mongoose';

const DOMAIN = 'velvet-review-cursor-v1';
const VERSION = 1;
const MAX_OPAQUE_BYTES = 3_072;

export type OpaqueReviewCursorPayload = {
  admin: boolean;
  reverse: boolean;
  arrayPhase: boolean;
  _id: mongoose.Types.ObjectId;
  createdAt?: unknown;
};

function deriveKey(): Buffer {
  const material = process.env.MONGODB_URI;
  if (!material) throw new Error('MONGODB_URI required for review cursors');
  return createHmac('sha256', DOMAIN).update(material).digest();
}

function packPayload(payload: OpaqueReviewCursorPayload): Buffer {
  const idBuf = Buffer.from(payload._id.id);
  const BSON = mongoose.mongo.BSON;
  const hasValue = !payload.arrayPhase;
  const createdSerialized = hasValue
    ? BSON.serialize({ createdAt: payload.createdAt })
    : Buffer.alloc(0);
  const createdBytes = Buffer.isBuffer(createdSerialized)
    ? createdSerialized
    : Buffer.from(createdSerialized);
  if (createdBytes.length > MAX_OPAQUE_BYTES) {
    throw new Error('cursor payload too large');
  }
  const buf = Buffer.alloc(3 + 12 + 2 + createdBytes.length);
  let o = 0;
  buf[o++] = VERSION;
  buf[o++] = (payload.admin ? 1 : 0) | (payload.reverse ? 2 : 0) | (payload.arrayPhase ? 4 : 0);
  buf[o++] = 0;
  idBuf.copy(buf, o);
  o += 12;
  buf.writeUInt16BE(createdBytes.length, o);
  o += 2;
  createdBytes.copy(buf, o);
  return buf;
}

function unpackPayload(buf: Buffer): OpaqueReviewCursorPayload | null {
  if (buf.length < 3 + 12 + 2 || buf[0] !== VERSION) return null;
  const flags = buf[1];
  const admin = (flags & 1) !== 0;
  const reverse = (flags & 2) !== 0;
  const arrayPhase = (flags & 4) !== 0;
  const id = new mongoose.Types.ObjectId(buf.subarray(3, 15));
  const len = buf.readUInt16BE(15);
  const rest = buf.subarray(17);
  if (rest.length !== len || len > MAX_OPAQUE_BYTES) return null;
  const BSON = mongoose.mongo.BSON;
  let createdAt: unknown;
  if (!arrayPhase) {
    if (len === 0) return null;
    try {
      const doc = BSON.deserialize(rest) as {
        createdAt?: unknown;
      };
      if (!Object.prototype.hasOwnProperty.call(doc, 'createdAt')) return null;
      createdAt = doc.createdAt;
    } catch {
      return null;
    }
  }
  return { admin, reverse, arrayPhase, _id: id, createdAt };
}

export function encodeOpaqueReviewCursor(payload: OpaqueReviewCursorPayload): string | null {
  try {
    const plain = packPayload(payload);
    const key = deriveKey();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `o.${Buffer.concat([iv, tag, enc]).toString('base64url')}`;
  } catch {
    return null;
  }
}

export function decodeOpaqueReviewCursor(token: string, admin: boolean, reverse: boolean): OpaqueReviewCursorPayload | null {
  if (!token.startsWith('o.')) return null;
  const raw = token.slice(2);
  if (!/^[A-Za-z0-9_-]{1,8192}$/.test(raw)) return null;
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
    const check = packPayload(payload);
  if (check.length !== plain.length || !timingSafeEqual(check, plain)) return null;
    return payload;
  } catch {
    return null;
  }
}

/** Values too large for opaque BSON use id-only array continuation (documented). */
export function encodeArrayPhaseCursor(
  admin: boolean,
  reverse: boolean,
  _id: mongoose.Types.ObjectId,
): string | null {
  return encodeOpaqueReviewCursor({ admin, reverse, arrayPhase: true, _id });
}