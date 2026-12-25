import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultNodes } from '../src/manifest/cluster.ts';
import { findFixes } from '../src/fix/search.ts';
import { check } from '../src/report/build.ts';
import { budget, type Json, manifests, workload } from './build.ts';

const group = (name: string): Json[] => [workload(name, { replicas: 2 }), budget(name, { minAvailable: 1 })];
const drains = (objects: Json[], parallelDrains: number) => {
  const options = { model: { events: new Set(['drain'] as const), parallelDrains } };
  const nodes = defaultNodes(2, 2);
  const { findings } = check(manifests(...objects), nodes, options, { now: () => 0 });
  const stuck = findings.filter(({ kind }) => kind === 'stuck-drain').map(({ events }) => events);
  return { stuck, fixes: () => findFixes(manifests(...objects), nodes, options, () => 0) };
};

test('two drains that wait for each other because of two workloads are found', () => {
  assert.deepEqual(drains(group('a'), 2).stuck, [], 'one workload alone lets one drain end');
  const both = [...group('a'), ...group('b')];
  assert.deepEqual(drains(both, 1).stuck, [], 'one drain at a time always ends');
  const together = drains(both, 2);
  assert.deepEqual(together.stuck, [2]);
  assert.deepEqual(
    together.fixes().map(({ workloads }) => workloads),
    [['Deployment/a', 'Deployment/b']],
  );
});
