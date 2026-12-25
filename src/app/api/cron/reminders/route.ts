import { timingSafeEqual } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { sendMasterDigestTelegram } from '@/lib/reminders';
import { retryPendingLeadNotifications } from '@/lib/lead-notify';
import {
  evaluateMonitorAndNotify,
  pingHealthcheck,
  recordCronFinish,
  recordCronStart,
  recordDigestResult,
} from '@/lib/monitor';

export const dynamic = 'force-dynamic';

function secretsMatch(provided: string, expected: string): boolean {
  try {
    const a = Buffer.from(provided);
    const b = Buffer.from(expected);
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function authorizeCron(req: NextRequest): boolean {
  const expected = process.env.CRON_SECRET?.trim();
  if (!expected || expected.length < 16) return false;

  const auth = req.headers.get('authorization') || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  return secretsMatch(bearer, expected);
}

/** Vercel Cron / manual: morning digest to master Telegram. */
export async function GET(req: NextRequest) {
  if (!authorizeCron(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    await recordCronStart('reminders');
    const result = await sendMasterDigestTelegram();
    await recordDigestResult({
      ok: result.ok,
      error: result.ok ? undefined : result.reason,
    });

    const retry = await retryPendingLeadNotifications();
    await pingHealthcheck('HEALTHCHECKS_REMINDERS_URL', result.ok);

    if (!result.ok) {
      await recordCronFinish('reminders', {
        ok: false,
        error: result.reason,
      });
      await evaluateMonitorAndNotify();
      return NextResponse.json(
        { ok: false, reason: result.reason, retry },
        { status: 502 },
      );
    }

    await recordCronFinish('reminders', { ok: true });
    await evaluateMonitorAndNotify();
    return NextResponse.json({
      ok: true,
      today: result.data.today.length,
      tomorrow: result.data.tomorrow.length,
      retry,
    });
  } catch (e) {
    console.error(
      JSON.stringify({
        src: 'cron',
        event: 'reminders_fail',
        kind: e instanceof Error ? e.name : 'error',
      }),
    );
    try {
      await recordCronFinish('reminders', { ok: false, error: 'cron_failed' });
      await recordDigestResult({ ok: false, error: 'cron_failed' });
      await pingHealthcheck('HEALTHCHECKS_REMINDERS_URL', false);
      await evaluateMonitorAndNotify();
    } catch {
      // Heartbeat write must not hide the original cron failure.
    }
    return NextResponse.json({ error: 'Cron failed' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  return GET(req);
}
