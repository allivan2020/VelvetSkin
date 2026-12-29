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

const CLIENT_STRING_UPDATE_FIELDS = [
  'generalNotes',
  'nextAppointment',
  'nextAppointmentTime',
  'nextAppointmentService',
] as const;

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function isServerVisit(visit: unknown): boolean {
  return (
    isRecord(visit) &&
    typeof visit.date === 'string' &&
    Array.isArray(visit.zones) &&
    visit.zones.every((zone) => typeof zone === 'string') &&
    typeof visit.notes === 'string' &&
    typeof visit.price === 'number' &&
    Number.isFinite(visit.price)
  );
}

export type ClientUpdatesCheck = 'persisted' | 'mismatch' | 'incomplete';

/** Inspects the raw server payload; never pass a client merged with fallbacks. */
export function checkClientUpdates(
  client: Record<string, unknown>,
  updates: Record<string, unknown>,
): ClientUpdatesCheck {
  let mismatch = false;
  for (const field of CLIENT_STRING_UPDATE_FIELDS) {
    const expected = updates[field];
    if (expected === undefined) continue;
    const actual = client[field];
    if (!hasOwn(client, field) || typeof actual !== 'string') {
      return 'incomplete';
    }
    if (typeof expected !== 'string') return 'incomplete';
    if (actual !== expected) mismatch = true;
  }
  if (updates.visits !== undefined) {
    const actual = client.visits;
    if (
      !Array.isArray(updates.visits) ||
      !hasOwn(client, 'visits') ||
      !Array.isArray(actual) ||
      !actual.every(isServerVisit)
    ) {
      return 'incomplete';
    }
    if (updates.visits.length !== actual.length) {
      mismatch = true;
    } else {
      for (let i = 0; i < updates.visits.length; i += 1) {
        if (visitSignature(updates.visits[i]) !== visitSignature(actual[i])) {
          mismatch = true;
          break;
        }
      }
    }
  }
  return mismatch ? 'mismatch' : 'persisted';
}

export function clientUpdatesPersisted(
  client: Record<string, unknown>,
  updates: Record<string, unknown>,
): boolean {
  return checkClientUpdates(client, updates) === 'persisted';
}

/** Keeps the given update fields that are actually present. */
export function pickClientUpdates<T extends object>(
  updates: T,
  fields: readonly string[],
): Partial<T> {
  const picked: Record<string, unknown> = {};
  const source = updates as Record<string, unknown>;
  for (const field of fields) {
    if (source[field] !== undefined) picked[field] = source[field];
  }
  return picked as Partial<T>;
}

/** Removes fields resolved by a later confirmed write; null when none remain. */
export function remainingClientUpdates<T extends object>(
  pending: T,
  resolved: object,
): Partial<T> | null {
  const done = resolved as Record<string, unknown>;
  const fields = Object.keys(pending).filter((field) => done[field] === undefined);
  const rest = pickClientUpdates(pending, fields);
  return Object.keys(rest).length > 0 ? rest : null;
}

/** Drops a note draft only when it is still the value this write confirmed. */
export function clearConfirmedNoteDraft(
  drafts: Record<string, string>,
  id: string,
  updates: Record<string, unknown> | undefined,
): Record<string, string> {
  const confirmed = updates?.generalNotes;
  if (typeof confirmed !== 'string') return drafts;
  if (!(id in drafts) || drafts[id] !== confirmed) return drafts;
  const next = { ...drafts };
  delete next[id];
  return next;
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

export type ClientListAnchor = {
  index: number;
  before: string[];
  after: string[];
};

export function clientListAnchor<T extends { _id: string }>(
  list: T[],
  id: string,
): ClientListAnchor | null {
  const index = list.findIndex((item) => item._id === id);
  if (index < 0) return null;
  return {
    index,
    before: list
      .slice(0, index)
      .reverse()
      .map((item) => item._id),
    after: list.slice(index + 1).map((item) => item._id),
  };
}

export function restoreClientAt<T extends { _id: string }>(
  current: T[],
  client: T,
  anchor: ClientListAnchor,
): T[] {
  if (current.some((item) => item._id === client._id)) {
    return replaceClientById(current, client);
  }
  const positions = new Map(current.map((item, i) => [item._id, i]));
  let at = Math.min(anchor.index, current.length);
  const previous = anchor.before.find((id) => positions.has(id));
  const following = anchor.after.find((id) => positions.has(id));
  if (previous !== undefined) {
    at = (positions.get(previous) as number) + 1;
  } else if (following !== undefined) {
    at = positions.get(following) as number;
  }
  return [...current.slice(0, at), client, ...current.slice(at)];
}
