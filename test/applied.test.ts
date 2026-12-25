import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findFixes } from '../src/fix/search.ts';
import { defaultNodes } from '../src/manifest/cluster.ts';
import type { Manifests } from '../src/manifest/types.ts';
import { DEFAULT_OPTIONS, type EventKind } from '../src/model/options.ts';
import { check } from '../src/report/build.ts';
import { budget, type Json, manifests, service, workload } from './build.ts';

const ZONE = 'topology.kubernetes.io/zone';
const HOSTNAME = 'kubernetes.io/hostname';
const nodes = defaultNodes(4, 2);
const model = { ...DEFAULT_OPTIONS, events: new Set<EventKind>(['drain', 'node-failure', 'rollout']) };

const shop = (replicas: number, topologyKey: string, maxSurge = 0): Json[] => [
  workload(
    'web',
    { replicas, strategy: { rollingUpdate: { maxSurge, maxUnavailable: 1 } } },
    {
      affinity: {
        podAntiAffinity: {
          requiredDuringSchedulingIgnoredDuringExecution: [
            { topologyKey, labelSelector: { matchLabels: { app: 'web' } } },
          ],
        },
      },
    },
  ),
  service('web'),
  budget('web', { maxUnavailable: 1 }),
];
const fix = (input: Manifests) => findFixes(input, nodes, { model }, () => 0)[0]!;

test('more pods than zones: one pod per node takes the place of one per zone', () => {
  const { changes, patch, steps, complete } = fix(manifests(...shop(2, ZONE)));
  assert.equal(complete, true);
  assert.deepEqual(changes, [
    'Deployment/web: replicas: 3',
    `Deployment/web: required pod anti-affinity over ${HOSTNAME} instead of ${ZONE}. Several pods can then share a zone`,
  ]);
  assert.match(patch, /topologyKey: kubernetes\.io\/hostname/);
  assert.doesNotMatch(patch, /preferredDuring/);
  // In one step the old pods, one in each zone, leave no node for the new ones.
  assert.equal(steps.length, 2);
  assert.match(steps[0]!, /with replicas: 2 for Deployment\/web/);
  assert.match(steps[1]!, /kubectl rollout status deployment\/web.* then apply replicas: 3/);
});

test('both steps of such a fix come to their end, and the whole in one step does not', () => {
  const [old, first, last] = [shop(2, ZONE), shop(2, HOSTNAME), shop(3, HOSTNAME)];
  const quiet = { ...DEFAULT_OPTIONS, events: new Set<EventKind>(), budget: 0 };
  const verdict = (from: Json[], to: Json[]) =>
    check({ ...manifests(...to), before: manifests(...from) }, nodes, { model: quiet, placement: 'any' })
      .verdict;
  assert.deepEqual(
    [verdict(old, last), verdict(old, first), verdict(first, last)],
    ['broken', 'holds', 'holds'],
  );
});

test('a change that fails only in one step gets the two steps as its fix', () => {
  const input = { ...manifests(...shop(3, HOSTNAME)), before: manifests(...shop(2, ZONE)) };
  const { changes, patch, steps } = fix(input);
  assert.deepEqual(changes, ['the same manifests, applied in two steps instead of one']);
  assert.equal(patch, '');
  assert.equal(steps.length, 2);
});

test('a fix for a change starts from what runs before it', () => {
  const one = [workload('web', { replicas: 1 }), service('web')];
  const image: Json = { containers: [{ name: 'main', image: 'app:2' }] };
  const input = {
    ...manifests(workload('web', { replicas: 1, strategy: { type: 'Recreate' } }, image), service('web')),
    before: manifests(...one),
  };
  const quiet = { ...DEFAULT_OPTIONS, events: new Set<EventKind>(), budget: 0 };
  assert.equal(check(input, nodes, { model: quiet }).verdict, 'broken');
  const [found] = findFixes(input, nodes, { model: quiet }, () => 0);
  assert.deepEqual(found!.changes, ['Deployment/web: maxSurge: 1, maxUnavailable: 0']);
});
