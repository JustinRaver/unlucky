import assert from 'node:assert/strict';
import { test } from 'node:test';
import { budgetStatus, Eviction, isHealthy, judgeEviction } from '../src/model/disruption.ts';
import { Phase, Word } from '../src/model/state.ts';
import { budget, type Json, stateWith, stepperFor, workload } from './build.ts';

function statusOf(spec: Json, replicas: number, phases: number[], kind = 'Deployment') {
  const stepper = stepperFor([
    workload('web', kind === 'DaemonSet' ? {} : { replicas }, {}, kind),
    budget('web', spec),
  ]);
  const { world, codec } = stepper;
  const state = stateWith(
    stepper,
    phases.map((phase, index) => [0, index % 3, phase]),
  );
  state.head[stepper.offset(world.workloads[0]!) + Word.Replicas] = replicas;
  return { ...budgetStatus(world, codec, state, world.budgets[0]!), budgets: world.budgets };
}
const ready = (count: number) => new Array<number>(count).fill(Phase.Available);

test('percentages of a budget are rounded up', () => {
  // https://kubernetes.io/docs/tasks/run-application/configure-pdb/#rounding-logic-when-specifying-percentages
  assert.equal(statusOf({ minAvailable: '50%' }, 7, ready(7)).desiredHealthy, 4);
  assert.equal(statusOf({ maxUnavailable: '30%' }, 5, ready(5)).disruptionsAllowed, 2);
  assert.equal(statusOf({ maxUnavailable: '1%' }, 1, ready(1)).disruptionsAllowed, 1);
  assert.equal(statusOf({ minAvailable: '51%' }, 2, ready(2)).disruptionsAllowed, 0);
});

test('maxUnavailable counts from the wanted size, minAvailable as a number does not', () => {
  assert.equal(statusOf({ maxUnavailable: 1 }, 4, ready(3)).disruptionsAllowed, 0);
  assert.equal(statusOf({ minAvailable: 2 }, 4, ready(3)).disruptionsAllowed, 1);
});

test('a budget with maxUnavailable over a DaemonSet allows nothing', () => {
  assert.equal(statusOf({ maxUnavailable: 1 }, 3, ready(3), 'DaemonSet').disruptionsAllowed, 0);
});

test('unready pods under IfHealthyBudget go only while enough others are healthy', () => {
  // https://kubernetes.io/docs/tasks/run-application/configure-pdb/#unhealthy-pod-eviction-policy
  const judge = (spec: Json, phases: number[], phase: number) => {
    const status = statusOf(spec, 3, phases);
    const healthy = isHealthy(status);
    return judgeEviction(phase, status.budgets, () => ({ ...status, healthy }));
  };
  const { Available, Unready } = Phase;
  assert.equal(judge({ minAvailable: 2 }, [Available, Available, Unready], Unready), Eviction.Unhealthy);
  assert.equal(judge({ minAvailable: 2 }, [Available, Unready, Unready], Unready), Eviction.Refused);
  assert.equal(judge({ minAvailable: 2 }, [Available, Available, Unready], Available), Eviction.Refused);
  const always = { minAvailable: 2, unhealthyPodEvictionPolicy: 'AlwaysAllow' };
  assert.equal(judge(always, [Available, Unready, Unready], Unready), Eviction.Unhealthy);
});

test('two budgets for one pod refuse every eviction, but not that of a pending pod', () => {
  const { budgets } = statusOf({ minAvailable: 1 }, 3, ready(3));
  const status = () => ({ disruptionsAllowed: 5, healthy: true });
  assert.equal(judgeEviction(Phase.Available, [...budgets, ...budgets], status), Eviction.TwoBudgets);
  assert.equal(judgeEviction(Phase.Bound, [...budgets, ...budgets], status), Eviction.NotRunning);
});
