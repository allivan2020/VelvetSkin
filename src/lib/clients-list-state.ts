export type ClientWriteOutcome = 'saved' | 'removed' | 'restore' | 'unknown';

export function clientWriteOutcomeFromStatus(status: number): ClientWriteOutcome {
  if (status >= 200 && status < 300) return 'saved';
  if (status === 404) return 'removed';
  return 'restore';
}

export function clientDeleteOutcomeFromStatus(
  status: number,
): ClientWriteOutcome {
  if (status >= 200 && status < 300) return 'removed';
  if (status === 404) return 'removed';
  return 'restore';
}

export function clientWriteOutcomeFromNetwork(): ClientWriteOutcome {
  return 'unknown';
}

export type ClientStateCheckResult = 'present' | 'removed' | 'pending';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function parseClientStateResponseText(text: string): {
  parseError: boolean;
  body?: unknown;
} {
  try {
    return { parseError: false, body: JSON.parse(text) as unknown };
  } catch {
    return { parseError: true };
  }
}

export function readClientFromStateBody(
  body: unknown,
  expectedId: string,
): Record<string, unknown> | null {
  if (!isRecord(body) || !isRecord(body.client)) return null;
  if (typeof body.client._id !== 'string' || body.client._id !== expectedId) {
    return null;
  }
  return body.client;
}

export function reconcileUnknownClientCheck(input: {
  status?: number;
  networkError?: boolean;
  parseError?: boolean;
  body?: unknown;
  expectedId: string;
}): ClientStateCheckResult {
  if (input.networkError) return 'pending';
  if (input.status === 404) return 'removed';
  if (input.parseError) return 'pending';
  if (input.status !== 200) return 'pending';
  const client = readClientFromStateBody(input.body, input.expectedId);
  if (!client) return 'pending';
  return 'present';
}

export function mergeClientsById<T extends { _id: string }>(
  current: T[],
  incoming: T[],
  removed: Set<string>,
): T[] {
  const seen = new Set(current.map((client) => client._id));
  const next = [...current];
  for (const client of incoming) {
    if (removed.has(client._id) || seen.has(client._id)) continue;
    seen.add(client._id);
    next.push(client);
  }
  return next;
}

export function replaceClientById<T extends { _id: string }>(
  current: T[],
  client: T,
): T[] {
  return current.map((item) => (item._id === client._id ? client : item));
}

export function readClientId(value: unknown): string | null {
  if (typeof value === 'string' && value) return value;
  if (value && typeof value === 'object' && 'toString' in value) {
    const text = String(value);
    if (/^[a-f\d]{24}$/i.test(text)) return text;
  }
  return null;
}

export function readPatchClientBody(
  body: unknown,
  expectedId: string,
): Record<string, unknown> | null {
  if (!isRecord(body)) return null;
  const directId = readClientId(body._id);
  if (directId === expectedId) return body;
  if (isRecord(body.client) && readClientId(body.client._id) === expectedId) {
    return body.client;
  }
  return null;
}

function visitSignature(visit: unknown): string {
  if (!isRecord(visit)) return '';
  const zones = Array.isArray(visit.zones)
    ? visit.zones.map((zone) => String(zone)).join('\u0001')
    : '';
  return [
    typeof visit.date === 'string' ? visit.date : '',
    zones,
    typeof visit.notes === 'string' ? visit.notes : '',
    typeof visit.price === 'number' ? String(visit.price) : '0',
  ].join('\u0002');
}

export function clientUpdatesPersisted(
  client: Record<string, unknown>,
  updates: Record<string, unknown>,
): boolean {
  if (
    updates.generalNotes !== undefined &&
    String(client.generalNotes ?? '') !== String(updates.generalNotes ?? '')
  ) {
    return false;
  }
  if (
    updates.nextAppointment !== undefined &&
    String(client.nextAppointment ?? '') !== String(updates.nextAppointment ?? '')
  ) {
    return false;
  }
  if (
    updates.nextAppointmentTime !== undefined &&
    String(client.nextAppointmentTime ?? '') !==
      String(updates.nextAppointmentTime ?? '')
  ) {
    return false;
  }
  if (
    updates.nextAppointmentService !== undefined &&
    String(client.nextAppointmentService ?? '') !==
      String(updates.nextAppointmentService ?? '')
  ) {
    return false;
  }
  if (updates.visits !== undefined) {
    if (!Array.isArray(updates.visits) || !Array.isArray(client.visits)) {
      return false;
    }
    if (updates.visits.length !== client.visits.length) return false;
    for (let i = 0; i < updates.visits.length; i += 1) {
      if (visitSignature(updates.visits[i]) !== visitSignature(client.visits[i])) {
        return false;
      }
    }
  }
  return true;
}

export function interpretPatchResponse(input: {
  status: number;
  parseError: boolean;
  body?: unknown;
  expectedId: string;
  updates: Record<string, unknown>;
}): ClientWriteOutcome {
  if (input.status === 404) return 'removed';
  if (input.status < 200 || input.status >= 300) return 'restore';
  if (input.parseError) return 'unknown';
  const client = readPatchClientBody(input.body, input.expectedId);
  if (!client) return 'unknown';
  if (!clientUpdatesPersisted(client, input.updates)) return 'unknown';
  return 'saved';
}

export function selectionStillCurrent(input: {
  requestId: number;
  currentRequestId: number;
  search: string;
  currentSearch: string;
  sort: string;
  currentSort: string;
}): boolean {
  return (
    input.requestId === input.currentRequestId &&
    input.search === input.currentSearch &&
    input.sort === input.currentSort
  );
}

export function applyReconciledClient<T extends { _id: string }>(
  current: T[],
  client: T,
  allowInsert: boolean,
): T[] {
  if (current.some((item) => item._id === client._id)) {
    return replaceClientById(current, client);
  }
  if (!allowInsert) return current;
  return [...current, client];
}
