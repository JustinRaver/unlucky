import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError, type KubeObject } from '../src/replay/api.ts';
import type { KwokCluster } from '../src/replay/cluster.ts';
import type { Driver } from '../src/replay/driver.ts';
import { Release } from '../src/replay/release.ts';
import { stepperFor, workload } from './build.ts';

const pod = (name: string, nodeName?: string): KubeObject => ({
  kind: 'Pod',
  metadata: { name, namespace: 'default' },
  spec: { nodeName },
});

/** Opens the gates of these pods while a controller deletes `victim` as soon as the first gate is open. */
async function release(pods: KubeObject[], victim: KubeObject): Promise<string[]> {
  const opened: string[] = [];
  const everything = () => ({
    pods,
    nodes: [{ metadata: { name: 'node' } }],
    ...{ deployments: [], statefulSets: [], replicaSets: [], budgets: [] },
  });
  const driver = {
    drains: new Map(),
    settle: async () => everything(),
    read: async () => everything(),
    silenceAll: async () => {},
    annotate: async ({ metadata }: KubeObject, name: string) => {
      pods = pods.filter((one) => one !== victim);
      if (metadata.name === victim.metadata.name) throw new ApiError(404, 'not found');
      metadata.annotations = { ...metadata.annotations, [name]: 'true' };
      opened.push(metadata.name);
    },
  };
  const stepper = stepperFor([workload('web')]);
  const state = stepper.newState();
  await new Release({} as KwokCluster, driver as unknown as Driver, stepper, new Set(['default'])).run(state);
  return opened;
}

test('a pod without a node may disappear while the gates of the others open', async () => {
  const waiting = pod('waiting');
  assert.deepEqual(await release([pod('first', 'node'), waiting, pod('last', 'node')], waiting), [
    'first',
    'last',
  ]);
});

test('a pod on a node never disappears before it may stop', async () => {
  const running = pod('running', 'node');
  await assert.rejects(release([pod('first', 'node'), running], running), { status: 404 });
});
