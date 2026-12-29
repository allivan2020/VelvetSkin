import mongoose from 'mongoose';

type Key = { _id: mongoose.Types.ObjectId; createdAt?: Date | string | null };

/** Pre–VS-05.3b filter kept for explain comparison on main-style date pages. */
export function reviewFilter(admin: boolean, cursor?: Key, reverse = false) {
  const base = admin ? {} : { isApproved: true };
  if (!cursor) return base;
  const value = cursor.createdAt ?? null;
  const op = reverse ? '$gt' : '$lt';
  const ranges: Record<string, unknown>[] = [{ createdAt: value, _id: { [op]: cursor._id } }];
  if (value !== null) ranges.push({ createdAt: { [op]: value } });
  if (reverse) {
    if (value === null) ranges.push({ createdAt: { $type: 'string' } });
    if (!(value instanceof Date)) ranges.push({ createdAt: { $type: 'date' } });
  } else {
    if (value instanceof Date) ranges.push({ createdAt: { $type: 'string' } });
    if (value !== null) ranges.push({ createdAt: null });
  }
  return { ...base, $or: ranges };
}