const UNAVAILABLE_NAMES = new Set([
  'MongoUnavailableError',
  'MongoServerSelectionError',
  'MongooseServerSelectionError',
  'MongoNetworkError',
  'MongoNetworkTimeoutError',
  'MongoNotConnectedError',
  'MongoTimeoutError',
  'MongoOperationTimeoutError',
  'PoolClearedError',
  'AbortError',
]);

export function isMongoUnavailableError(error: unknown): boolean {
  let current: unknown = error;
  const seen = new Set<unknown>();

  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const name = (current as { name?: unknown }).name;
    if (typeof name === 'string' && UNAVAILABLE_NAMES.has(name)) {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }

  return false;
}

export const MONGO_UNAVAILABLE_MESSAGE =
  'Сервіс тимчасово недоступний. Спробуйте пізніше.';
