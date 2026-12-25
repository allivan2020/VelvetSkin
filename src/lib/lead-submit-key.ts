export type LeadSubmitPayload = {
  name: string;
  contact: string;
  experience?: string;
  selections?: string[];
  type?: string;
};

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

export function readLeadSuccess(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const data = body as { success?: unknown; id?: unknown };
  if (data.success !== true) return null;
  if (typeof data.id === 'string' && data.id.trim()) return data.id;
  if (data.id && typeof data.id === 'object' && '$oid' in (data.id as object)) {
    const oid = (data.id as { $oid?: unknown }).$oid;
    return typeof oid === 'string' ? oid : null;
  }
  if (data.id != null) return String(data.id);
  return null;
}
