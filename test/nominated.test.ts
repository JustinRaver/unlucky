import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Phase } from '../src/model/state.ts';
import { type Json, stateWith, stepperFor, workload } from './build.ts';

const HOST = 'kubernetes.io/hostname';
const classes: Json[] = ['low', 'high'].map((name, value) => ({
  kind: 'PriorityClass',
  metadata: { name },
  value,
}));
const against = (app: string): Json => ({
  podAntiAffinity: {
    requiredDuringSchedulingIgnoredDuringExecution: [
      { topologyKey: HOST, labelSelector: { matchLabels: { app } } },
    ],
  },
});

/** The nodes for a pod of `small`, while a pod of `big` waits for its victims on node 1. */
function nodesFor(big: Json, small: Json, running: [number, number, number?][] = []): number[] {
  const stepper = stepperFor([...classes, workload('big', {}, big), workload('small', {}, small)]);
  const state = stateWith(stepper, [[0, 1, Phase.Unscheduled], ...running]);
  const kind = stepper.world.kinds.findIndex((one) => one.workload === 1);
  return stepper.scheduler.feasibleNodes(state, kind);
}

// https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/scheduler/framework/runtime/framework.go RunFilterPluginsWithNominatedPods
test('a less important pod keeps away from the node of a nominated pod with anti-affinity against it', () => {
  const big = { priorityClassName: 'high', affinity: against('small') };
  assert.deepEqual(nodesFor(big, { priorityClassName: 'low' }), [0, 2]);
  const small = { priorityClassName: 'low', affinity: against('big') };
  assert.deepEqual(nodesFor({ priorityClassName: 'high' }, small), [0, 2]);
});

test('a more important pod does not yield to a nominated one', () => {
  const big = { priorityClassName: 'low', affinity: against('small') };
  assert.deepEqual(nodesFor(big, { priorityClassName: 'high' }), [0, 1, 2]);
});

test('a nominated pod counts in a spread, but only on its own node', () => {
  const spread = {
    maxSkew: 1,
    topologyKey: HOST,
    whenUnsatisfiable: 'DoNotSchedule',
    labelSelector: { matchExpressions: [{ key: 'app', operator: 'In', values: ['big', 'small'] }] },
  };
  const small = { priorityClassName: 'low', topologySpreadConstraints: [spread] };
  assert.deepEqual(nodesFor({ priorityClassName: 'high' }, small), [0, 2]);
  assert.deepEqual(
    nodesFor({ priorityClassName: 'high' }, small, [
      [1, 0],
      [1, 2],
    ]),
    [1],
    'node 1 is the emptiest, also with the nominated pod',
  );
});

test('a nominated pod is no company, because it may never come', () => {
  const affinity = {
    podAffinity: {
      requiredDuringSchedulingIgnoredDuringExecution: [
        { topologyKey: HOST, labelSelector: { matchLabels: { app: 'big' } } },
      ],
    },
  };
  assert.deepEqual(nodesFor({ priorityClassName: 'high' }, { priorityClassName: 'low', affinity }), []);
});
