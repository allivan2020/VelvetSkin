import { NextResponse } from 'next/server';
import { getHealthSnapshot } from '@/lib/monitor';

export const dynamic = 'force-dynamic';

async function readHealth() {
  try {
    return await getHealthSnapshot();
  } catch {
    return {
      ok: false,
      db: false,
      remindersCron: 'pending' as const,
      busySyncCron: 'pending' as const,
      digest: 'pending' as const,
      telegramDelivery: 'degraded' as const,
      failedCount: 0,
    };
  }
}

export async function GET() {
  const snapshot = await readHealth();
  return NextResponse.json(snapshot, { status: snapshot.ok ? 200 : 503 });
}

export async function HEAD() {
  const snapshot = await readHealth();
  return new NextResponse(null, { status: snapshot.ok ? 200 : 503 });
}
