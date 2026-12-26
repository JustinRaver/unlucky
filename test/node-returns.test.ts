import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Reference } from '../conformance/reference.ts';
import { Release } from '../src/replay/release.ts';
import { defaultNodes } from '../src/manifest/cluster.ts';
import type { KubeObject } from '../src/replay/api.ts';
import type { KwokCluster } from '../src/replay/cluster.ts';
import type { Driver } from '../src/replay/driver.ts';
import { stepperFor, workload } from './build.ts';

/** On how many nodes the two pods can be after all machines of a zone failed and came back. */
function spreadAfterReturn(topologySpreadConstraints: object[]): number[] {
  const stepper = stepperFor(
    [workload('web', { replicas: 2 }, { topologySpreadConstraints })],
    defaultNodes(3, 1),
    {
      drainedNodes: 'stay',
    },
  );
  const reference = new Reference(stepper, 100_000);
  assert.ok(reference.settle());
  reference.apply({ kind: 'drain', node: 2 });
  assert.ok(reference.settle());
  reference.apply({ kind: 'node-failure', nodes: [0, 1] });
  assert.ok(reference.settle());
  reference.apply({ kind: 'node-back', nodes: [0, 1] });
  const nodesOf = reference.settle()!.map((state) => {
    const nodes = Array.from(state.pods.subarray(0, state.count), (one) => stepper.codec.node(one));
    assert.ok(nodes.every((node) => node === 0 || node === 1));
    return new Set(nodes).size;
  });
  return [...new Set(nodesOf)].sort();
}

test('the first machine that comes back can get all pods that wait', () => {
  const spread = {
    maxSkew: 1,
    topologyKey: 'kubernetes.io/hostname',
    whenUnsatisfiable: 'DoNotSchedule',
    nodeTaintsPolicy: 'Honor',
    labelSelector: { matchLabels: { app: 'web' } },
  };
  assert.deepEqual(spreadAfterReturn([spread]), [1, 2]);
});

test('no machine stays down after all of them came back', () => {
  const stepper = stepperFor([workload('web')], defaultNodes(3, 1));
  const reference = new Reference(stepper, 100_000);
  reference.settle();
  reference.apply({ kind: 'node-failure', nodes: [0, 1, 2] });
  reference.settle();
  reference.apply({ kind: 'node-back', nodes: [0, 1, 2] });
  const { node } = stepper.codec.layout;
  for (const state of reference.settle()!) {
    assert.deepEqual([...state.head.subarray(node, node + 3)], [0, 0, 0]);
  }
});

test('the replay does not touch the pods of a node that somebody deleted meanwhile', async () => {
  const stepper = stepperFor([workload('web')], defaultNodes(3, 1), { drainedNodes: 'leave' });
  const own: KubeObject = {
    kind: 'Pod',
    metadata: { name: 'web', namespace: 'default' },
    spec: { nodeName: 'node-1' },
  };
  let pods = [own];
  const everything = () => ({
    pods,
    nodes: [{ metadata: { name: 'node-1' } }],
    ...{ deployments: [], statefulSets: [], replicaSets: [], budgets: [] },
  });
  const drains = new Map([['node-1', new Set()]]);
  const driver = {
    drains,
    settle: async () => {
      const seen = everything();
      drains.delete('node-1');
      return seen;
    },
    read: async () => everything(),
    silenceAll: async () => {},
    completeDrain: async () => {
      pods = [];
    },
    annotate: async () => assert.fail('the pod is gone'),
  };
  await new Release({} as KwokCluster, driver as unknown as Driver, stepper, new Set(['default'])).run(
    stepper.newState(),
  );
  assert.deepEqual(pods, []);
});
