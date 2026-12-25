import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type ClusterEvent, generateCase } from '../conformance/generate.ts';
import { explainDifference } from '../conformance/known.ts';
import { Reference } from '../conformance/reference.ts';
import { parseManifests, type SourceFile } from '../src/manifest/parse.ts';
import { DEFAULT_OPTIONS, EVENT_KINDS, type ModelOptions } from '../src/model/options.ts';
import type { State } from '../src/model/state.ts';
import { Stepper } from '../src/model/stepper.ts';
import { compileWorld } from '../src/model/world.ts';
import type { Snapshot } from '../src/replay/snapshot.ts';

const EVERY_KIND = { ...DEFAULT_OPTIONS, events: new Set(EVENT_KINDS), races: true, failureBudget: 99 };

function referenceFor(file: SourceFile, own: Partial<ModelOptions> = {}): Reference {
  const manifests = parseManifests([file]);
  // Another node of the shared cluster stays alive.
  const outsider = { ...manifests.nodes[0]!, name: 'outsider', labels: {} };
  const options = { ...EVERY_KIND, drainedNodes: 'stay' as const, ...own };
  return new Reference(
    new Stepper(compileWorld(manifests, [...manifests.nodes, outsider], options)),
    300_000,
  );
}

/** The ready pods on the node, over all the states: normally, and with deletions one after the other. */
function readyOn(reference: Reference, before: State[], event: ClusterEvent, line: string) {
  const amounts = (states: Snapshot[]) =>
    [...new Set(states.map((lines) => lines.filter((own) => own === line).length))].sort();
  const oneByOne = amounts(reference.settleOneByOne(before, event)!);
  reference.possible = before;
  reference.apply(event);
  return { normal: amounts(reference.settle()!.map((state) => reference.snapshot(state))), oneByOne };
}

/**
 * Case 12: the 3 pods of w0 have to be spread over the nodes n1 and n2 with a skew of 1, and n1 dies with 2 of them.
 * While one of the 2 still counts, a new pod may go to n2, next to the one that runs there; after that no more.
 */
test('a pod can take a place between two evictions from a dead node that it does not get after both', () => {
  const { file, events } = generateCase(12);
  const reference = referenceFor(file);
  const [scale, rollout, failure] = events;
  for (const event of [scale!, rollout!]) {
    assert.ok(reference.settle());
    reference.apply(event);
  }
  const pod = (node: string) => `pod Deployment/w0 version 0 on s12-${node} ready`;
  const count = (state: State, node: string) =>
    reference.snapshot(state).filter((line) => line === pod(node)).length;
  const before = reference.settle()!.filter((state) => count(state, 'n1') === 2 && count(state, 'n2') === 1);
  assert.ok(before.length > 0);
  assert.deepEqual(readyOn(reference, before, failure!, pod('n2')), { normal: [1], oneByOne: [1, 2] });
});

test('a pod can take a place between two deletions of a rollout that it does not get after both', () => {
  const node = (name: string) => `
apiVersion: v1
kind: Node
metadata: { name: ${name}, labels: { kubernetes.io/hostname: ${name} } }
status: { allocatable: { cpu: 8, memory: 8Gi, pods: 20 } }
---`;
  const text = `${node('a')}${node('b')}
apiVersion: apps/v1
kind: Deployment
metadata: { name: web }
spec:
  replicas: 2
  strategy: { type: RollingUpdate, rollingUpdate: { maxSurge: 0, maxUnavailable: 2 } }
  selector: { matchLabels: { app: web } }
  template:
    metadata: { labels: { app: web } }
    spec:
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: kubernetes.io/hostname
          whenUnsatisfiable: DoNotSchedule
          labelSelector: { matchLabels: { app: web } }
      containers: [{ name: web, image: web }]
`;
  const reference = referenceFor({ name: 'web.yaml', text }, { budget: 1 });
  const before = reference.settle()!;
  const line = 'pod Deployment/web version 1 on a ready';
  assert.deepEqual(readyOn(reference, before, { kind: 'rollout', workload: 0 }, line), {
    normal: [1],
    oneByOne: [0, 1, 2],
  });
});

test('only a state of the model with single deletions counts as one', () => {
  const facts = { oldBudgets: new Set<string>(), exceedsQuota: false, replacedTwice: new Set<string>() };
  const oneByOne = () => [['pod a on n1 ready', 'pod b waiting']];
  const allowed = [['pod a waiting', 'pod b waiting']];
  assert.equal(explainDifference(oneByOne()[0]!, allowed, { ...facts, oneByOne }), 'one-by-one');
  assert.equal(
    explainDifference(['pod a on n2 ready', 'pod b waiting'], allowed, { ...facts, oneByOne }),
    null,
  );
});
