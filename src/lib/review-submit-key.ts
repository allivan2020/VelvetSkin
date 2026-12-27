export type ReviewSubmitPayload = {
  name: string;
  text: string;
};

const OBJECT_ID_PATTERN = /^[a-f\d]{24}$/i;

export function createReviewIdempotencyKey() {
  return crypto.randomUUID();
}

export function fingerprintReviewPayload(payload: ReviewSubmitPayload) {
  return JSON.stringify({
    name: payload.name.trim(),
    text: payload.text.trim(),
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

export function readReviewSuccess(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const data = body as { success?: unknown; id?: unknown };
  if (data.success !== true) return null;
  return readMongoObjectId(data.id);
}

export function keepSubmitErrorAfterCaptchaRefresh(
  currentError: string | null,
  captchaError: string,
): string | null {
  if (!currentError || currentError === captchaError) return null;
  return currentError;
}

export function canCloseReviewModal(isSending: boolean): boolean {
  return !isSending;
}

export function shouldApplyReviewCloseTimer(
  scheduledSession: number,
  currentSession: number,
): boolean {
  return scheduledSession === currentSession;
}

export function canSubmitReview(input: {
  captchaToken: string | null;
  allowCaptchalessRetry: boolean;
}): boolean {
  return Boolean(input.captchaToken) || input.allowCaptchalessRetry;
}

export function shouldAllowCaptchalessRetry(input: {
  status: number | null;
  code?: string;
}): boolean {
  if (input.status === null) return true;
  if (input.status === 500 || input.status === 503) return true;
  return input.status === 409 && input.code === 'REVIEW_IN_PROGRESS';
}
