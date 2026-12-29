import mongoose from 'mongoose';
import { arrayPhaseFilter, reverseScanPipeline, scalarStreamFilter } from '../src/lib/review-query';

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

export { scalarStreamFilter, arrayPhaseFilter, reverseScanPipeline };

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
  return (reverse ? [...arrays, ...scalar] : [...scalar, ...arrays]).map((d) => String(d._id));
}

type PlanNode = {
  stage?: string;
  indexName?: string;
  queryPlan?: PlanNode;
  inputStage?: PlanNode;
  inputStages?: PlanNode[];
};

function planChain(node: PlanNode | undefined): string {
  if (!node) return '';
  if (node.queryPlan) return planChain(node.queryPlan);
  let out = `${node.stage ?? '?'}${node.indexName ? `[${node.indexName}]` : ''}`;
  if (node.inputStage) out += ` <- ${planChain(node.inputStage)}`;
  if (node.inputStages) out += ` <- (${node.inputStages.map(planChain).join(' | ')})`;
  return out;
}

export async function explainQuery(
  col: mongoose.mongo.Collection,
  filter: Record<string, unknown>,
  sort: Record<string, 1 | -1>,
  limit: number,
) {
  const ex = await col.find(filter).sort(sort).limit(limit).explain('executionStats');
  return {
    plan: planChain(ex.queryPlanner?.winningPlan as PlanNode | undefined),
    docs: Number(ex.executionStats?.totalDocsExamined ?? 0),
    keys: Number(ex.executionStats?.totalKeysExamined ?? 0),
    returned: Number(ex.executionStats?.nReturned ?? 0),
    ms: Number(ex.executionStats?.executionTimeMillis ?? 0),
  };
}
