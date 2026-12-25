import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultNodes } from '../src/manifest/cluster.ts';
import { NodeFlag, Phase } from '../src/model/state.ts';
import { Step } from '../src/model/steps.ts';
import { placementOrder } from '../src/replay/order.ts';
import { stateWith, stepperFor, workload } from './build.ts';

test('Kubernetes evicts no pods from dead nodes while no node at all is ready', () => {
  const stepper = stepperFor([workload('web', { replicas: 1 })], defaultNodes(2, 2));
  const { codec } = stepper;
  const evictions = (dead: number[]) => {
    const state = stateWith(stepper, [[0, 0, Phase.Unready]]);
    for (const node of dead) state.head[codec.layout.node + node] = NodeFlag.Down | NodeFlag.Detected;
    stepper.current.copyFrom(state);
    let count = 0;
    stepper.expand((step) => {
      if (step === Step.TaintEviction) count++;
    });
    return count;
  };
  assert.equal(evictions([0]), 1);
  assert.equal(evictions([0, 1]), 0);
});

test('the replay places pods in an order that a spread rule allows', () => {
  const spread = {
    maxSkew: 1,
    topologyKey: 'kubernetes.io/hostname',
    whenUnsatisfiable: 'DoNotSchedule',
    labelSelector: { matchLabels: { app: 'web' } },
  };
  const stepper = stepperFor(
    [workload('web', { replicas: 4 }, { topologySpreadConstraints: [spread] })],
    defaultNodes(2, 2),
  );
  const target = stateWith(stepper, [
    [0, 0],
    [0, 0],
    [0, 1],
    [0, 1],
  ]);
  const nodes = placementOrder(stepper, target).map((pod) => stepper.codec.node(pod));
  assert.notEqual(nodes[0], nodes[1]);
  assert.notEqual(nodes[2], nodes[3]);
});

test('the first toleration that matches says how long a pod stays on a dead node', () => {
  const unreachable = { key: 'node.kubernetes.io/unreachable', operator: 'Exists', effect: 'NoExecute' };
  const tolerations = [{ ...unreachable, tolerationSeconds: 90 }, { operator: 'Exists' }, { ...unreachable }];
  const secondsWith = (list: object[]) =>
    stepperFor([workload('web', {}, { tolerations: list })]).world.workloads[0]!.unreachableSeconds;
  assert.equal(secondsWith(tolerations), 90);
  assert.equal(secondsWith(tolerations.toReversed()), null);
});
