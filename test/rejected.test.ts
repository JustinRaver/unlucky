import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Word } from '../src/model/state.ts';
import { requests, stepperFor, workload } from './build.ts';

test('a controller never gets a pod that the API server rejects, also without a quota', () => {
  const range = {
    kind: 'LimitRange',
    metadata: { name: 'team' },
    spec: { limits: [{ type: 'Container', min: { cpu: '300m' } }] },
  };
  const podsWith = (cpu: string) => {
    const stepper = stepperFor([range, workload('web', { replicas: 2 }, requests(cpu))]);
    const state = stepper.newState();
    state.head[stepper.offset(stepper.world.workloads[0]!) + Word.Spec] = 2;
    stepper.settle(state);
    return state.count;
  };
  assert.equal(podsWith('300m'), 2);
  assert.equal(podsWith('250m'), 0);
});
