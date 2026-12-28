export type LeadDeleteOutcome = 'removed' | 'restore' | 'unknown';

export function leadDeleteOutcomeFromStatus(status: number): LeadDeleteOutcome {
  if (status >= 200 && status < 300) return 'removed';
  if (status === 404 || status === 409) return 'removed';
  return 'restore';
}

export function leadDeleteOutcomeFromNetwork(): LeadDeleteOutcome {
  return 'unknown';
}

export function restoreLeadAtIndex<T extends { _id: string }>(
  leads: T[],
  lead: T,
  index: number,
): T[] {
  if (leads.some((item) => item._id === lead._id)) return leads;
  const next = [...leads];
  const at =
    Number.isInteger(index) && index >= 0
      ? Math.min(index, next.length)
      : next.length;
  next.splice(at, 0, lead);
  return next;
}

export function applyLeadDeleteOutcome<T extends { _id: string }>(
  leads: T[],
  lead: T,
  index: number,
  outcome: LeadDeleteOutcome,
): T[] {
  const without = leads.filter((item) => item._id !== lead._id);
  if (outcome === 'restore') {
    return restoreLeadAtIndex(without, lead, index);
  }
  return without;
}

export function isOpenAdminLeadStatus(status: unknown): boolean {
  if (status == null || status === '') return true;
  return status === 'Новий' || status === 'В роботі';
}

export type LeadStateCheckResult = 'restore' | 'removed' | 'pending';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readLeadId(lead: unknown): string | null {
  if (!isRecord(lead) || typeof lead._id !== 'string' || !lead._id) return null;
  return lead._id;
}

export function parseLeadStateResponseText(text: string): {
  parseError: boolean;
  body?: unknown;
} {
  try {
    return { parseError: false, body: JSON.parse(text) as unknown };
  } catch {
    return { parseError: true };
  }
}

export function reconcileUnknownDeleteCheck(input: {
  status?: number;
  networkError?: boolean;
  parseError?: boolean;
  body?: unknown;
  expectedId: string;
}): LeadStateCheckResult {
  if (input.networkError) return 'pending';
  if (input.status === 404) return 'removed';
  if (input.parseError) return 'pending';
  if (input.status !== 200) return 'pending';
  if (!isRecord(input.body)) return 'pending';
  if (input.body.open !== true && input.body.open !== false) return 'pending';
  const leadId = readLeadId(input.body.lead);
  if (!leadId || leadId !== input.expectedId) return 'pending';
  return input.body.open ? 'restore' : 'removed';
}

export function applyUnknownDeleteSync<T extends { _id: string }>(
  leads: T[],
  lead: T,
  index: number,
  result: LeadStateCheckResult,
): T[] {
  const without = leads.filter((item) => item._id !== lead._id);
  if (result === 'restore') {
    return restoreLeadAtIndex(without, lead, index);
  }
  return without;
}

export function parseLeadCreatedAt(value: unknown): Date | null {
  if (value == null || value === '') return null;
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) return null;
  return date;
}
