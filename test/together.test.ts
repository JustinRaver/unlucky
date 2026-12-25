import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseManifests } from '../src/manifest/parse.ts';
import { DEFAULT_OPTIONS } from '../src/model/options.ts';
import { NodeFlag } from '../src/model/state.ts';
import { Step } from '../src/model/steps.ts';
import { Stepper } from '../src/model/stepper.ts';
import { compileWorld } from '../src/model/world.ts';

/** The sets of nodes that the node controller can notice next when all three machines of a zone are dead. */
function noticed(races: boolean): string[] {
  const nodes = ['a', 'b', 'c'].map(
    (name) =>
      `{ apiVersion: v1, kind: Node, metadata: { name: ${name}, labels: { topology.kubernetes.io/zone: z } }, status: { allocatable: { cpu: 4 } } }`,
  );
  const manifests = parseManifests([{ name: 'nodes.yaml', text: nodes.join('\n---\n') }]);
  const stepper = new Stepper(compileWorld(manifests, manifests.nodes, { ...DEFAULT_OPTIONS, races }));
  const at = stepper.codec.layout.node;
  const state = stepper.newState();
  for (let node = 0; node < 3; node++) state.head[at + node] = NodeFlag.Down;
  stepper.current.copyFrom(state);
  const found: string[] = [];
  stepper.expand((step) => {
    if (step !== Step.NodeDetected) return;
    found.push([0, 1, 2].filter((node) => stepper.next.head[at + node]! & NodeFlag.Detected).join());
  });
  return found;
}

test('machines that fail together are noticed together, and with races also one by one', () => {
  assert.deepEqual(noticed(false), ['0,1,2']);
  assert.deepEqual(noticed(true), ['0,1,2', '0', '1', '2']);
});
