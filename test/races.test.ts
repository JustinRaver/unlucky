import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Word } from '../src/model/state.ts';
import { Step } from '../src/model/steps.ts';
import { ApiError, KubeApi, type KubeObject } from '../src/replay/api.ts';
import { hasNewSize, hasOpenDaemonChoice } from '../src/replay/races.ts';
import { stepperFor, workload } from './build.ts';

test('the choice of a DaemonSet rollout is open until the replay looks at it', () => {
  const chosen = { step: Step.SyncDaemonSet, victims: [1] };
  const steps = [
    { step: Step.Apply, victims: [] },
    chosen,
    { step: Step.DeletePods, victims: [2] },
    { step: Step.Schedule, victims: [] },
    { step: Step.Preempt, victims: [] },
  ];
  assert.deepEqual(
    steps.map((_, index) => hasOpenDaemonChoice(steps, index)),
    [false, false, false, true, false],
  );
  const without = steps.map((step) => (step === chosen ? { ...step, victims: [] } : step));
  assert.equal(hasOpenDaemonChoice(without, 3), false);
});

test('a rollout can change the size, and only then do the budgets have to count again', () => {
  const stepper = stepperFor([workload('web'), workload('db')]);
  const before = stepper.newState();
  const after = stepper.newState();
  assert.equal(hasNewSize(stepper, before, after), false);
  after.head[stepper.codec.offset(stepper.world.workloads[1]!) + Word.Replicas] = 4;
  assert.equal(hasNewSize(stepper, before, after), true);
});

class FailingApi extends KubeApi {
  readonly #status: number;
  constructor(status: number) {
    super('');
    this.#status = status;
  }
  override async request(): Promise<never> {
    throw new ApiError(this.#status, 'no');
  }
}

test('a pod that is gone needs no deletion, but any other failure counts', async () => {
  const pod: KubeObject = { kind: 'Pod', metadata: { name: 'one', namespace: 'default' } };
  await new FailingApi(404).deletePod(pod, 0);
  assert.equal(await new FailingApi(404).find(pod), null);
  await assert.rejects(new FailingApi(409).deletePod(pod, 0), { status: 409 });
  await assert.rejects(new FailingApi(500).find(pod), { status: 500 });
});
