import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultNodes } from '../src/manifest/cluster.ts';
import { Phase } from '../src/model/state.ts';
import { clusterObjects } from '../src/replay/objects.ts';
import { isByOrdinal, placementOrder } from '../src/replay/order.ts';
import { stateWith, stepperFor, workload } from './build.ts';

test('a first state that needs a past is placed without the order of the ordinals', () => {
  const spread = {
    maxSkew: 1,
    topologyKey: 'topology.kubernetes.io/zone',
    whenUnsatisfiable: 'DoNotSchedule',
    labelSelector: { matchLabels: { app: 'db' } },
  };
  const pod = { topologySpreadConstraints: [spread] };
  const stepper = stepperFor([workload('db', { replicas: 3 }, pod, 'StatefulSet')], defaultNodes(2, 2));
  const { world, codec } = stepper;
  const orderOf = (nodes: number[]) => {
    const target = stateWith(stepper, []);
    nodes.forEach((node, ordinal) => {
      const kind = world.kinds.findIndex((one) => one.ordinal === ordinal && one.revision === 0);
      target.add(codec.pack(kind, node, Phase.Available));
    });
    return placementOrder(stepper, target);
  };
  assert.equal(isByOrdinal(stepper, orderOf([0, 1, 0])), true);
  assert.equal(isByOrdinal(stepper, orderOf([0, 0, 1])), false, 'two pods in one zone come last');
});

test('with gates only the replay ends the waits of a pod', () => {
  const deployment = workload('web', { minReadySeconds: 10 });
  const files = [{ name: 'web.yaml', text: JSON.stringify(deployment) }];
  const specOf = (gated: boolean) => {
    const [object] = clusterObjects(files, { gated });
    const { minReadySeconds, template } = object!.spec as {
      minReadySeconds: number;
      template: { spec: { terminationGracePeriodSeconds: number } };
    };
    return [minReadySeconds, template.spec.terminationGracePeriodSeconds];
  };
  assert.deepEqual(specOf(false), [10, 1]);
  assert.deepEqual(specOf(true), [3600, 3600]);
});
