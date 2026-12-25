export type LeadSubmitPayload = {
  name: string;
  contact: string;
  experience?: string;
  selections?: string[];
  type?: string;
};

const OBJECT_ID_PATTERN = /^[a-f\d]{24}$/i;

export function createLeadIdempotencyKey() {
  return crypto.randomUUID();
}

export function fingerprintLeadPayload(payload: LeadSubmitPayload) {
  return JSON.stringify({
    name: payload.name.trim(),
    contact: payload.contact.trim(),
    experience: (payload.experience || '').trim(),
    selections: [...(payload.selections || [])].map((item) => item.trim()),
    type: (payload.type || '').trim(),
  });
}

export function readMongoObjectId(value: unknown): string | null {
  if (typeof value === 'string' && OBJECT_ID_PATTERN.test(value)) {
    return value;
  }
  if (value && typeof value === 'object' && '$oid' in value) {
    const oid = (value as { $oid?: unknown }).$oid;
    if (typeof oid === 'string' && OBJECT_ID_PATTERN.test(oid)) {
      return oid;
    }
  }
  return null;
}

export function readLeadSuccess(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const data = body as { success?: unknown; id?: unknown };
  if (data.success !== true) return null;
  return readMongoObjectId(data.id);
}
