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

export function nextCaptchaErrorAfterTurnstileEvent(
  event: 'success' | 'error' | 'expire',
  captchaErrorMessage: string,
): string | null {
  if (event === 'error') return captchaErrorMessage;
  return null;
}

export function canCloseReviewModal(isSending: boolean): boolean {
  return !isSending;
}

export function reviewModalCloseAction(input: {
  isSending: boolean;
  isSubmitted: boolean;
}): 'block' | 'reset-success' | 'keep-draft' {
  if (!canCloseReviewModal(input.isSending)) return 'block';
  if (input.isSubmitted) return 'reset-success';
  return 'keep-draft';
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

export function captchalessRetryAllowed(input: {
  allowCaptchalessRetry: boolean;
  retryFingerprint: string;
  currentFingerprint: string;
}): boolean {
  return (
    input.allowCaptchalessRetry &&
    input.retryFingerprint.length > 0 &&
    input.retryFingerprint === input.currentFingerprint
  );
}

export function shouldAllowCaptchalessRetry(input: {
  status: number | null;
  code?: string;
  confirmed?: boolean;
}): boolean {
  if (input.status === null) return true;
  if (
    input.status >= 200 &&
    input.status < 300 &&
    input.confirmed !== true
  ) {
    return true;
  }
  if (input.status === 500 || input.status === 503) return true;
  return input.status === 409 && input.code === 'REVIEW_IN_PROGRESS';
}

export function reviewSubmitOutcome(input: {
  status: number | null;
  body: unknown;
  code?: string;
}): {
  successId: string | null;
  uncertain: boolean;
  allowCaptchalessRetry: boolean;
} {
  if (input.status === null) {
    return { successId: null, uncertain: true, allowCaptchalessRetry: true };
  }

  const successId = readReviewSuccess(input.body);
  if (input.status >= 200 && input.status < 300 && successId) {
    return {
      successId,
      uncertain: false,
      allowCaptchalessRetry: false,
    };
  }

  if (input.status >= 200 && input.status < 300) {
    return { successId: null, uncertain: true, allowCaptchalessRetry: true };
  }

  return {
    successId: null,
    uncertain: false,
    allowCaptchalessRetry: shouldAllowCaptchalessRetry({
      status: input.status,
      code: input.code,
    }),
  };
}
