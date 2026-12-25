import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultNodes } from '../src/manifest/cluster.ts';
import { Phase } from '../src/model/state.ts';
import { isByOrdinal } from '../src/replay/order.ts';
import { stepperFor, workload } from './build.ts';

test('an ordered StatefulSet does not create a pod while an earlier one waits for a node', () => {
  const sets = ['db', 'log'].map((name) => workload(name, { replicas: 3 }, {}, 'StatefulSet'));
  const stepper = stepperFor(sets, defaultNodes(3, 3));
  const { world, codec } = stepper;
  const pod = (set: number, ordinal: number, node: number, phase: number) =>
    codec.pack(
      world.kinds.findIndex((one) => one.workload === set && one.ordinal === ordinal && one.revision === 0),
      node,
      phase,
    );
  const order = [pod(0, 1, 0, Phase.Available), pod(1, 0, 1, Phase.Available)];
  const waiting = (set: number, ordinal: number) => [pod(set, ordinal, -1, Phase.Unscheduled)];
  assert.equal(isByOrdinal(stepper, order), true);
  assert.equal(isByOrdinal(stepper, order, waiting(0, 0)), false, 'db-0 waits and db-1 runs');
  assert.equal(isByOrdinal(stepper, order, waiting(0, 2)), true, 'db-2 comes after db-1');
  assert.equal(isByOrdinal(stepper, order, waiting(1, 1)), true, 'the pods of another set do not matter');
});
