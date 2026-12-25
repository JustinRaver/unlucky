import assert from 'node:assert/strict';
import { test } from 'node:test';
import { explainDifference, type Facts } from '../conformance/known.ts';

const pod = (node: string, phase: string) => `pod ReplicaSet/web version 0 on ${node} ${phase}`;
const facts: Facts = {
  oldBudgets: new Set(),
  exceedsQuota: false,
  replacedTwice: new Set(),
  placedAfterTaint: [pod('n0', 'stopping')],
};

test('a pod that is younger than the taint of its node excuses only itself', () => {
  const model = [pod('n0', 'stopping'), pod('n1', 'ready')];
  const seen = [pod('n0', 'stopping'), ...model];
  assert.equal(explainDifference(seen, [model], facts), 'late-taint');
  assert.equal(explainDifference(seen, [model], { ...facts, placedAfterTaint: [] }), null);
  assert.equal(explainDifference([pod('n0', 'stopping'), ...seen], [model], facts), null);
  assert.equal(explainDifference([...seen, 'Service/web has 1 ready endpoints'], [model], facts), null);
});
