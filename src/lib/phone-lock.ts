import mongoose, { type ClientSession } from 'mongoose';
import connectToDatabase from '@/lib/mongodb';
import ClientPhoneLock from '@/models/ClientPhoneLock';

export async function lockPhone(phone: string, session: ClientSession) {
  await ClientPhoneLock.updateOne(
    { _id: phone },
    { $set: { touchedAt: new Date() } },
    { upsert: true, session },
  );
}

export async function withPhoneLock<T>(
  phone: string,
  work: (session: ClientSession) => Promise<T>,
): Promise<T> {
  await connectToDatabase();
  const session = await mongoose.startSession();
  let result: T | undefined;
  let completed = false;
  try {
    await session.withTransaction(async () => {
      await lockPhone(phone, session);
      result = await work(session);
      completed = true;
    });
  } finally {
    await session.endSession();
  }
  if (!completed) {
    throw new Error('phone_lock_failed');
  }
  return result as T;
}
