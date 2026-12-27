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

export function reconcileUnknownDeleteCheck(input: {
  status?: number;
  open?: boolean;
  networkError?: boolean;
}): LeadStateCheckResult {
  if (input.networkError) return 'pending';
  if (input.status === 404) return 'removed';
  if (input.status === 200) return input.open ? 'restore' : 'removed';
  return 'pending';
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
