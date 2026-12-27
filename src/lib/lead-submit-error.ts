export const LEAD_CONFLICT_CODE = 'LEAD_CONFLICT';
export const LEAD_IN_PROGRESS_CODE = 'LEAD_IN_PROGRESS';

export type LeadSubmitErrorKind =
  | 'invalid'
  | 'captcha'
  | 'conflict'
  | 'inProgress'
  | 'rateLimit'
  | 'server'
  | 'unavailable'
  | 'network'
  | 'unconfirmed';

export function readLeadErrorCode(body: unknown): string {
  if (!body || typeof body !== 'object' || !('code' in body)) return '';
  return String((body as { code?: unknown }).code || '');
}

export function classifyLeadSubmitFailure(input: {
  status: number | null;
  body: unknown;
}): LeadSubmitErrorKind {
  if (input.status === null) return 'network';

  if (input.status >= 200 && input.status < 300) {
    return 'unconfirmed';
  }

  if (input.status === 400) return 'invalid';
  if (input.status === 403) return 'captcha';
  if (input.status === 409) {
    const code = readLeadErrorCode(input.body);
    if (code === LEAD_IN_PROGRESS_CODE) return 'inProgress';
    if (code === LEAD_CONFLICT_CODE) return 'conflict';
    const message =
      input.body && typeof input.body === 'object' && 'error' in input.body
        ? String((input.body as { error?: unknown }).error || '')
        : '';
    if (message.includes('зберігається') || message.includes('сохраняется')) {
      return 'inProgress';
    }
    return 'conflict';
  }
  if (input.status === 429) return 'rateLimit';
  if (input.status === 503) return 'unavailable';
  if (input.status === 500) return 'server';
  return 'server';
}

export function leadSubmitErrorMessageKey(
  kind: LeadSubmitErrorKind,
):
  | 'errors.invalid'
  | 'errors.captchaSubmit'
  | 'errors.conflict'
  | 'errors.inProgress'
  | 'errors.rateLimit'
  | 'errors.server'
  | 'errors.unavailable'
  | 'errors.network'
  | 'errors.unconfirmed' {
  switch (kind) {
    case 'invalid':
      return 'errors.invalid';
    case 'captcha':
      return 'errors.captchaSubmit';
    case 'conflict':
      return 'errors.conflict';
    case 'inProgress':
      return 'errors.inProgress';
    case 'rateLimit':
      return 'errors.rateLimit';
    case 'unavailable':
      return 'errors.unavailable';
    case 'network':
      return 'errors.network';
    case 'unconfirmed':
      return 'errors.unconfirmed';
    default:
      return 'errors.server';
  }
}

export function shouldApplyBookingSessionTimer(
  scheduledSession: number,
  currentSession: number,
): boolean {
  return scheduledSession === currentSession;
}

export function nextBookingCaptchaErrorAfterTurnstileEvent(
  event: 'success' | 'error' | 'expire',
  captchaErrorMessage: string,
  currentCaptchaError: string | null,
): string | null {
  if (event === 'error') return captchaErrorMessage;
  if (event === 'success') return null;
  return currentCaptchaError;
}
