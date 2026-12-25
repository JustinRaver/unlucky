import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultNodes } from '../src/manifest/cluster.ts';
import { DEFAULT_OPTIONS, type EventKind } from '../src/model/options.ts';
import { check } from '../src/report/build.ts';
import { budget, type Json, manifests, service, workload } from './build.ts';

const apart = (topologyKey: string): Json => ({
  affinity: {
    podAntiAffinity: {
      requiredDuringSchedulingIgnoredDuringExecution: [
        { topologyKey, labelSelector: { matchLabels: { app: 'web' } } },
      ],
    },
  },
});
const reasonsOf = (objects: Json[], nodes = defaultNodes(4, 2)) => {
  const model = { ...DEFAULT_OPTIONS, events: new Set<EventKind>(['drain', 'node-failure']) };
  const { findings } = check(manifests(...objects), nodes, { model, placement: 'likely' });
  return findings.find(({ kind }) => kind === 'outage')!.why.join(' ');
};

test('the reason of an outage names the moment and the pod that keeps the new one away', () => {
  const why = reasonsOf([
    workload('web', { replicas: 2 }, apart('topology.kubernetes.io/zone')),
    service('web'),
    budget('web', { maxUnavailable: 1 }),
  ]);
  assert.match(why, /^After step 2 the pod of web that replaces the evicted one still waits for a node: /);
  assert.match(
    why,
    /is refused by the required anti-affinity against the pod of web on node-\w, which is still terminating/,
  );
  assert.match(
    why,
    /are refused by the required anti-affinity against the pod of web on node-\w, which does not run/,
  );
});
