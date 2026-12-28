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
