import mongoose from 'mongoose';
import { arrayPhaseFilter, scalarStreamFilter } from '../src/lib/review-query';

type Key = { _id: mongoose.Types.ObjectId; createdAt?: Date | string | null };

/** Pre–VS-05.3b filter for explain comparisons only (tests). */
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

export { scalarStreamFilter, arrayPhaseFilter };

export async function expectedReviewWalkIds(
  col: mongoose.mongo.Collection,
  filter: Record<string, unknown>,
  reverse: boolean,
): Promise<string[]> {
  const order = reverse ? 1 : -1;
  const scalar = await col
    .find({ $and: [filter, { $expr: { $not: { $isArray: '$createdAt' } } }] })
    .sort({ createdAt: order, _id: order })
    .toArray();
  const arrays = await col
    .find({ $and: [filter, { $expr: { $isArray: '$createdAt' } }] })
    .sort({ _id: order })
    .toArray();
  return [...scalar, ...arrays].map((d) => String(d._id));
}

export function walkExplainStages(doc: {
  executionStats?: {
    executionTimeMillis?: number;
    totalDocsExamined?: number;
    totalKeysExamined?: number;
    nReturned?: number;
    executionStages?: Record<string, unknown>;
  };
}): {
  chain: string[];
  indexName?: string;
  examined: number;
  keys: number;
  returned: number;
  ms: number;
} {
  const stats = doc.executionStats;
  const chain: string[] = [];
  let node: Record<string, unknown> | undefined = stats?.executionStages as Record<string, unknown>;
  let indexName: string | undefined;
  while (node) {
    const stage = node.stage;
    if (typeof stage === 'string') chain.push(stage);
    if (typeof node.indexName === 'string') indexName = node.indexName;
    node = node.inputStage as Record<string, unknown> | undefined;
  }
  return {
    chain,
    indexName,
    examined: stats?.totalDocsExamined ?? 0,
    keys: stats?.totalKeysExamined ?? 0,
    returned: stats?.nReturned ?? 0,
    ms: stats?.executionTimeMillis ?? 0,
  };
}

export async function timeExplain(
  col: mongoose.mongo.Collection,
  filter: Record<string, unknown>,
  sort: Record<string, 1 | -1>,
  limit: number,
  runs = 7,
): Promise<{ p50: number; p95: number; sample: ReturnType<typeof walkExplainStages> }> {
  const times: number[] = [];
  let sample = walkExplainStages({});
  for (let i = 0; i < runs; i++) {
    const ex = await col.find(filter).sort(sort).limit(limit).explain('executionStats');
    sample = walkExplainStages(ex);
    times.push(sample.ms);
  }
  times.sort((a, b) => a - b);
  const p50 = times[Math.floor(times.length / 2)] ?? 0;
  const p95 = times[Math.ceil(times.length * 0.95) - 1] ?? 0;
  return { p50, p95, sample };
}