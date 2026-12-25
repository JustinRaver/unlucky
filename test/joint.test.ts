import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NodeSpec } from '../src/manifest/types.ts';
import { parseClusterFile } from '../src/manifest/cluster.ts';
import type { PartialOptions } from '../src/check/options.ts';
import { check } from '../src/report/build.ts';
import { budget, type Json, manifests, service, workload } from './build.ts';

const pools: NodeSpec[] = parseClusterFile(
  JSON.stringify({ nodes: [{ labels: { pool: 'p0' } }, { labels: { pool: 'p1' } }] }),
  'cluster.yaml',
);

/** Whether a workload can stay without its pods for ever, as `kind after events`. */
const wayOf = (objects: Json[], name: string, model: PartialOptions['model']) =>
  check(manifests(...objects), pools, { model, placement: 'any' }, { now: () => 0 })
    .findings.filter(({ kind, object }) => kind === 'stuck-workload' && object.name === name)
    .map(({ kind, events }) => `${kind} after ${events}`);

test('two groups that block a drain each can together leave a third one without a node', () => {
  const pinned = (name: string, pool: string) => [
    workload(name, { replicas: 1 }, { nodeSelector: { pool } }),
    budget(name, { minAvailable: 1 }),
  ];
  const free = workload('free', { replicas: 1 });
  const model = { events: new Set(['drain'] as const), parallelDrains: 2 };
  assert.deepEqual(wayOf([...pinned('a', 'p0'), free], 'free', model), []);
  assert.deepEqual(wayOf([...pinned('a', 'p0'), ...pinned('b', 'p1'), free], 'free', model), [
    'stuck-workload after 2',
  ]);
});

test('a way that needs a drain to end is wrong when another group never lets it end', () => {
  const own = [
    workload('own', { replicas: 2 }, { nodeSelector: { pool: 'p1' }, tolerations: [{ operator: 'Exists' }] }),
    service('own'),
    budget('own', { minAvailable: 1 }),
  ];
  const blocker = (name: string, pool: string) => [
    workload(name, { replicas: 1 }, { nodeSelector: { pool } }),
    budget(name, { minAvailable: 1 }),
  ];
  const model = { events: new Set(['drain'] as const), parallelDrains: 2, drainedNodes: 'leave' as const };
  assert.deepEqual(wayOf(own, 'own', model), ['stuck-workload after 1'], 'alone the node goes away');
  assert.deepEqual(wayOf([...own, ...blocker('a', 'p1'), ...blocker('b', 'p0')], 'own', model), []);
});
