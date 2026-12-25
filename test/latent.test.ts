import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseClusterFile } from '../src/manifest/cluster.ts';
import { check } from '../src/report/build.ts';
import { budget, manifests, workload } from './build.ts';

test('a drain that never ends lets a second budget block the other node, too', () => {
  const nodes = parseClusterFile(
    JSON.stringify({ nodes: [{ labels: { pool: 'p0' } }, { labels: { pool: 'p1' } }] }),
    'cluster',
  );
  // `single` holds up the drain of its node, so `pair` cannot move there and holds up the drain of the other one.
  const input = manifests(
    workload('single', { replicas: 1 }, { nodeSelector: { pool: 'p0' } }),
    budget('single', { minAvailable: 1 }),
    workload('pair', { replicas: 2 }),
    budget('pair', { minAvailable: 1 }),
    workload('free', { replicas: 1 }),
  );
  const model = { events: new Set(['drain'] as const), parallelDrains: 2 };
  const { findings } = check(input, nodes, { model, placement: 'any' }, { now: () => 0 });
  const stuck = findings.filter(({ kind }) => kind === 'stuck-workload').map(({ title }) => title);
  assert.deepEqual(stuck.sort(), ['Deployment/free', 'Deployment/pair']);
});
