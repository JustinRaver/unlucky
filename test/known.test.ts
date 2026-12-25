import assert from 'node:assert/strict';
import { test } from 'node:test';
import { explainDifference, type Facts } from '../conformance/known.ts';

const nothing: Facts = { oldBudgets: new Set(), exceedsQuota: false, replacedTwice: new Set() };
const pod = (name: string, phase = 'ready') => `pod ${name} version 0 on n0 ${phase}`;

test('an old budget status excuses only the line of this budget', () => {
  const facts = { ...nothing, oldBudgets: new Set(['web']) };
  const model = ['PodDisruptionBudget/web allows 1', pod('Deployment/web')];
  assert.equal(
    explainDifference(['PodDisruptionBudget/web allows 0', model[1]!], [model], facts),
    'old-budget',
  );
  assert.equal(explainDifference([model[0]!, pod('Deployment/web', 'unready')], [model], facts), null);
  const other = ['PodDisruptionBudget/db allows 0', pod('Deployment/web')];
  assert.equal(explainDifference(other, [['PodDisruptionBudget/db allows 1', model[1]!]], facts), null);
});

test('a quota that let in too many pods excuses only more pods', () => {
  const facts = { ...nothing, exceedsQuota: true };
  const model = ['Service/web has 1 ready endpoints', pod('Deployment/web')];
  const more = ['Service/web has 2 ready endpoints', pod('Deployment/web'), pod('Deployment/web')];
  assert.equal(explainDifference(more, [model], facts), 'exceeded-quota');
  assert.equal(explainDifference(more, [model], nothing), null);
  assert.equal(explainDifference([...more, 'Deployment/web wants 3'], [model], facts), null);
  assert.equal(explainDifference([model[0]!, pod('Deployment/web', 'unready')], [model], facts), null);
});

test('a pod that was replaced twice excuses only this pod', () => {
  const facts = { ...nothing, replacedTwice: new Set(['db-1']) };
  const model = [pod('StatefulSet/db-0'), pod('StatefulSet/db-1')];
  assert.equal(
    explainDifference([model[0]!, pod('StatefulSet/db-1', 'unready')], [model], facts),
    'replaced-twice',
  );
  assert.equal(explainDifference([pod('StatefulSet/db-0', 'unready'), model[1]!], [model], facts), null);
});
