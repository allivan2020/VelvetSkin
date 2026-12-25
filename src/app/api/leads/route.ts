import { NextResponse } from 'next/server';
import { createPublicLead } from '@/lib/create-lead';
import {
  isMongoUnavailableError,
  MONGO_UNAVAILABLE_MESSAGE,
} from '@/lib/mongo-unavailable';

export async function POST(req: Request) {
  try {
    return await createPublicLead(req);
  } catch (e) {
    console.error(e);
    if (isMongoUnavailableError(e)) {
      return NextResponse.json(
        { error: MONGO_UNAVAILABLE_MESSAGE },
        { status: 503 },
      );
    }
    return NextResponse.json(
      { error: 'Внутрішня помилка сервера при створенні' },
      { status: 500 },
    );
  }
}
