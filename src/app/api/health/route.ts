import { NextResponse } from 'next/server';
import { getHealthSnapshot } from '@/lib/monitor';

export const dynamic = 'force-dynamic';

async function healthResponse() {
  try {
    const snapshot = await getHealthSnapshot();
    return NextResponse.json(snapshot, { status: snapshot.ok ? 200 : 503 });
  } catch {
    return NextResponse.json(
      { ok: false, db: false },
      { status: 503 },
    );
  }
}

export async function GET() {
  return healthResponse();
}

export async function HEAD() {
  const snapshot = await getHealthSnapshot();
  return new NextResponse(null, { status: snapshot.ok ? 200 : 503 });
}
