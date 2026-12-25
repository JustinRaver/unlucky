import { defaultNodes } from '../src/manifest/cluster.ts';
import { parseManifests } from '../src/manifest/parse.ts';
import type { Manifests, NodeSpec } from '../src/manifest/types.ts';
import { DEFAULT_OPTIONS, type ModelOptions } from '../src/model/options.ts';
import { Phase, type State } from '../src/model/state.ts';
import { Stepper } from '../src/model/stepper.ts';
import { compileWorld } from '../src/model/world.ts';

export type Json = Record<string, unknown>;

export function workload(name: string, spec: Json = {}, pod: Json = {}, kind = 'Deployment'): Json {
  const labels = { app: name };
  const template = { metadata: { labels }, spec: { containers: [{ name: 'main', image: 'app' }], ...pod } };
  return { kind, metadata: { name }, spec: { selector: { matchLabels: labels }, ...spec, template } };
}

export function budget(name: string, spec: Json): Json {
  const selector = { matchLabels: { app: name } };
  return { kind: 'PodDisruptionBudget', metadata: { name }, spec: { selector, ...spec } };
}

export function service(name: string): Json {
  return { kind: 'Service', metadata: { name }, spec: { selector: { app: name } } };
}

export function requests(cpu: string): Json {
  return { containers: [{ name: 'main', image: 'app', resources: { requests: { cpu } } }] };
}

export function manifests(...items: Json[]): Manifests {
  return parseManifests([{ name: 'test', text: JSON.stringify({ kind: 'List', items }) }]);
}

export function stepperFor(
  objects: Json[],
  nodes: NodeSpec[] = defaultNodes(3, 3),
  options: Partial<ModelOptions> = {},
): Stepper {
  return new Stepper(compileWorld(manifests(...objects), nodes, { ...DEFAULT_OPTIONS, ...options }));
}

/** A state with these pods, each as [index of the workload, node, phase]. */
export function stateWith(stepper: Stepper, pods: [number, number, number?][]): State {
  const { world, codec } = stepper;
  const state = stepper.newState();
  for (const [owner, node, phase = Phase.Available] of pods) {
    const kind = world.kinds.findIndex(({ workload: index, revision }) => index === owner && revision === 0);
    state.add(codec.pack(kind, node, phase));
  }
  return state;
}
