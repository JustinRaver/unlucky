import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { KubeObject } from '../src/replay/api.ts';
import type { KwokCluster } from '../src/replay/cluster.ts';
import { Driver } from '../src/replay/driver.ts';

const TAINT = 'node.kubernetes.io/unreachable';

/** Two dead nodes without pods. The node controller of this cluster needs no time. */
class FakeCluster {
  readonly ready = new Map([
    ['node-1', false],
    ['node-2', false],
  ]);
  /** Runs at each write for a node. */
  onWrite = async () => {};

  readonly api = {
    list: async (kind: string): Promise<KubeObject[]> => {
      if (kind !== 'Node') return [];
      return [...this.ready].map(([name, ready]) => ({
        kind,
        metadata: { name },
        spec: { taints: ready ? [] : ['NoSchedule', 'NoExecute'].map((effect) => ({ key: TAINT, effect })) },
        status: { conditions: [{ type: 'Ready', status: ready ? 'True' : 'Unknown' }] },
      }));
    },
    path: (...parts: string[]) => parts.join('/'),
    request: () => this.onWrite(),
    patch: async (_kind: string, _namespace: string, name: string) => {
      await this.onWrite();
      this.ready.set(name, true);
    },
  };

  async activity() {
    return { open: 0, total: 1, added: new Map(), scheduler: { open: 0, total: 1 } };
  }
}

test('nobody takes a node for lost while it comes back', async () => {
  const cluster = new FakeCluster();
  const driver = new Driver(cluster as unknown as KwokCluster, false, 1000, 0);
  await driver.silence('node-1');
  await driver.silence('node-2');
  let waits = 0;
  cluster.onWrite = async () => {
    // What another case on the same cluster does at this moment.
    await driver.untilQuiet();
    waits++;
  };
  await driver.bringBack(['node-1', 'node-2'], []);
  assert.equal(waits, 4);
  const { nodes } = await driver.untilQuiet();
  assert.deepEqual(
    nodes.map(({ spec }) => spec!.taints),
    [[], []],
  );
});
