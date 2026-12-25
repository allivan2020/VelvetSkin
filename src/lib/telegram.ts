export type NotifyTelegramResult =
  | { ok: true; messageId?: number }
  | {
      ok: false;
      reason: string;
      kind: TelegramFailKind;
      retryable: boolean;
      uncertain: boolean;
      status?: number;
      retryAfterMs?: number;
      deferred?: boolean;
    };

type TelegramAttemptResult = NotifyTelegramResult;

export type TelegramFailKind =
  | 'not_configured'
  | 'empty_message'
  | 'unauthorized'
  | 'rate_limit'
  | 'server'
  | 'client'
  | 'timeout'
  | 'network';

const TELEGRAM_TIMEOUT_MS = Number(process.env.TELEGRAM_TIMEOUT_MS) || 8_000;
const TELEGRAM_MAX_ATTEMPTS = 3;
const TELEGRAM_RETRY_BUDGET_MS =
  Number(process.env.TELEGRAM_RETRY_BUDGET_MS) || 8_000;
/** Telegram Bot API hard limit for sendMessage text. */
const TELEGRAM_MAX_TEXT = 4096;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function logTelegramEvent(
  event: string,
  fields: Record<string, string | number | boolean | null | undefined>,
) {
  const payload = {
    src: 'telegram',
    event,
    ...fields,
  };
  const line = JSON.stringify(payload);
  if (event.endsWith('_ok') || event === 'send_ok' || event === 'recovered') {
    console.info(line);
  } else {
    console.error(line);
  }
}

function classifyHttpFailure(
  status: number,
  errorCode: number | undefined,
): {
  kind: TelegramFailKind;
  retryable: boolean;
  uncertain: boolean;
} {
  const code = errorCode || status;
  if (status === 401 || code === 401) {
    return { kind: 'unauthorized', retryable: false, uncertain: false };
  }
  if (status === 429 || code === 429) {
    return { kind: 'rate_limit', retryable: true, uncertain: false };
  }
  if (status >= 500 || (typeof errorCode === 'number' && errorCode >= 500)) {
    return { kind: 'server', retryable: true, uncertain: false };
  }
  return { kind: 'client', retryable: false, uncertain: false };
}

function retryDelayMs(attempt: number): number {
  return attempt * 500;
}

async function sendTelegramOnce(
  token: string,
  chatId: string,
  text: string,
): Promise<TelegramAttemptResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TELEGRAM_TIMEOUT_MS);

  try {
    const response = await fetch(
      `https://api.telegram.org/bot${token}/sendMessage`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        }),
        signal: controller.signal,
      },
    );

    const data = (await response.json().catch(() => null)) as {
      ok?: boolean;
      description?: string;
      error_code?: number;
      result?: { message_id?: number };
      parameters?: { retry_after?: number };
    } | null;

    if (response.ok && data?.ok === true) {
      return { ok: true, messageId: data.result?.message_id };
    }

    const classified = classifyHttpFailure(response.status, data?.error_code);
    const retryAfterSec = data?.parameters?.retry_after;
    const retryAfterMs =
      classified.kind === 'rate_limit' &&
      typeof retryAfterSec === 'number' &&
      retryAfterSec > 0
        ? retryAfterSec * 1000
        : undefined;

    return {
      ok: false,
      reason: classified.kind,
      kind: classified.kind,
      retryable: classified.retryable,
      uncertain: classified.uncertain,
      status: response.status,
      retryAfterMs,
    };
  } catch (err) {
    const timeout = err instanceof Error && err.name === 'AbortError';
    return {
      ok: false,
      reason: timeout ? 'timeout' : 'network',
      kind: timeout ? 'timeout' : 'network',
      retryable: false,
      uncertain: true,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Telegram notify for serverless:
 * timeout, limited retries for definite 429/5xx, no blind retry after
 * timeout/network. Always await before returning from a route —
 * fire-and-forget is dropped when the isolate freezes.
 */
export async function notifyTelegram(
  text: string,
  context?: { channel?: string; leadId?: string },
): Promise<NotifyTelegramResult> {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const chatId = process.env.TELEGRAM_CHAT_ID?.trim();
  const channel = context?.channel || 'generic';
  const leadId = context?.leadId;

  if (!token || !chatId) {
    logTelegramEvent('send_fail', {
      channel,
      leadId,
      kind: 'not_configured',
    });
    return {
      ok: false,
      reason: 'not_configured',
      kind: 'not_configured',
      retryable: false,
      uncertain: false,
    };
  }

  const safeText = String(text ?? '').slice(0, TELEGRAM_MAX_TEXT).trim();
  if (!safeText) {
    return {
      ok: false,
      reason: 'empty_message',
      kind: 'empty_message',
      retryable: false,
      uncertain: false,
    };
  }

  let last: TelegramAttemptResult = {
    ok: false,
    reason: 'unknown',
    kind: 'network',
    retryable: false,
    uncertain: true,
  };

  const startedAt = Date.now();

  for (let attempt = 1; attempt <= TELEGRAM_MAX_ATTEMPTS; attempt++) {
    const result = await sendTelegramOnce(token, chatId, safeText);
    last = result;

    if (result.ok) {
      logTelegramEvent('send_ok', {
        channel,
        leadId,
        attempt,
        messageId: result.messageId ?? null,
      });
      return result;
    }

    logTelegramEvent('send_fail', {
      channel,
      leadId,
      attempt,
      kind: result.kind,
      status: result.status ?? null,
      retryable: result.retryable,
      uncertain: result.uncertain,
      retryAfterMs: result.retryAfterMs ?? null,
    });

    // Timeout/network may have reached Telegram: do not retry blindly.
    if (result.uncertain || !result.retryable || attempt === TELEGRAM_MAX_ATTEMPTS) {
      return result;
    }

    const waitMs = result.retryAfterMs ?? retryDelayMs(attempt);
    const elapsed = Date.now() - startedAt;
    if (waitMs > TELEGRAM_RETRY_BUDGET_MS - elapsed) {
      logTelegramEvent('retry_deferred', {
        channel,
        leadId,
        waitMs,
        budgetMs: TELEGRAM_RETRY_BUDGET_MS,
      });
      return { ...result, deferred: true, retryAfterMs: waitMs };
    }

    await sleep(waitMs);
  }

  return last;
}
