import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultNodes } from '../src/manifest/cluster.ts';
import { DEFAULT_OPTIONS } from '../src/model/options.ts';
import { check } from '../src/report/build.ts';
import { budget, type Json, manifests, workload } from './build.ts';

const quota = (pods: number): Json => ({
  apiVersion: 'v1',
  kind: 'ResourceQuota',
  metadata: { name: 'team' },
  spec: { hard: { pods: String(pods) } },
});
const autoscaler = (maxReplicas: number): Json => ({
  apiVersion: 'autoscaling/v2',
  kind: 'HorizontalPodAutoscaler',
  metadata: { name: 'web' },
  spec: { scaleTargetRef: { kind: 'Deployment', name: 'web' }, minReplicas: 2, maxReplicas },
});

function notedBudgets(limits: Json, ...others: Json[]): string[] {
  const input = manifests(workload('web', { replicas: 2 }), budget('web', limits), ...others);
  const model = { ...DEFAULT_OPTIONS, events: new Set(['drain'] as const), budget: 1 };
  return check(input, defaultNodes(), { model })
    .notes.filter(({ reason }) => reason.includes('keeps its old status'))
    .map(({ object, path }) => `${object} ${path}`);
}

test('a budget that follows the size gets a note when a quota can refuse the pods of a new size', () => {
  const noted = (path: string) => [`PodDisruptionBudget/web ${path}`];
  assert.deepEqual(
    notedBudgets({ maxUnavailable: 1 }, autoscaler(4), quota(3)),
    noted('spec.maxUnavailable'),
  );
  assert.deepEqual(
    notedBudgets({ minAvailable: '50%' }, autoscaler(4), quota(3)),
    noted('spec.minAvailable'),
  );
  // The other workload can take the room.
  const other = workload('other', { replicas: 2 });
  assert.deepEqual(
    notedBudgets({ maxUnavailable: 1 }, autoscaler(4), quota(5), other),
    noted('spec.maxUnavailable'),
  );
});

test('a budget gets no note when its status does not depend on the size or all pods have room', () => {
  assert.deepEqual(notedBudgets({ minAvailable: 1 }, autoscaler(4), quota(3)), []);
  assert.deepEqual(notedBudgets({ maxUnavailable: 1 }, autoscaler(4), quota(4)), []);
  assert.deepEqual(notedBudgets({ maxUnavailable: 1 }, autoscaler(4)), []);
});
