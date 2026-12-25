import type { Way } from '../check/ways.ts';
import { ZONE } from '../manifest/cluster.ts';
import { NodeFlag, Phase, type State } from '../model/state.ts';
import type { Stepper } from '../model/stepper.ts';
import { Narrator, type Readiness } from './words.ts';

/** The cluster at one moment of a story, for a page that draws it. */
export interface Picture {
  nodes: NodePicture[];
  pods: PodPicture[];
  services: Readiness[];
}

export interface NodePicture {
  name: string;
  zone: string | null;
  state: 'up' | 'cordoned' | 'draining' | 'down' | 'gone';
}

export interface PodPicture {
  /** A pod keeps its number from picture to picture. */
  id: number;
  workload: string;
  /** What the pod is called in the story: `db-1`, or only `web`. */
  name: string;
  version: number;
  /** Index of its node, or `null` while it waits for one. */
  node: number | null;
  state: 'waiting' | 'starting' | 'ready' | 'stopping' | 'lost';
}

/** The cluster at the start of a way and after each of its steps. */
export function drawWay({ stepper, trace }: Way): Picture[] {
  const names = new PodNumbers(stepper);
  return [trace.start, ...trace.steps.map(({ after }) => after)].map((state) =>
    draw(stepper, state, names.follow(state)),
  );
}

function draw(stepper: Stepper, state: State, numbers: number[]): Picture {
  const { world, codec } = stepper;
  const flagsOf = (node: number) => state.head[codec.layout.node + node]!;
  return {
    nodes: world.nodes.map(({ name, labels }, node) => ({
      name,
      zone: labels[ZONE] ?? null,
      state: describeNode(flagsOf(node)),
    })),
    pods: numbers.map((id, index) => {
      const pod = state.pods[index]!;
      const { workload, revision, ordinal } = world.kinds[codec.kind(pod)]!;
      const { kind, title } = world.workloads[workload]!.spec;
      const phase = codec.phase(pod);
      const node = phase === Phase.Unscheduled ? null : codec.node(pod);
      const isLost = node !== null && (flagsOf(node) & NodeFlag.Down) !== 0;
      return {
        id,
        workload: title,
        name: kind === 'StatefulSet' ? `${title}-${ordinal}` : title,
        version: revision + 1,
        node,
        state: isLost ? 'lost' : describePhase(phase),
      };
    }),
    services: new Narrator(stepper).readiness(state),
  };
}

function describeNode(flags: number): NodePicture['state'] {
  if (flags & NodeFlag.Gone) return 'gone';
  if (flags & NodeFlag.Down) return 'down';
  if (flags & NodeFlag.Draining) return 'draining';
  return flags & NodeFlag.Cordoned ? 'cordoned' : 'up';
}

function describePhase(phase: number): PodPicture['state'] {
  switch (phase) {
    case Phase.Unscheduled:
      return 'waiting';
    case Phase.Bound:
    case Phase.Unready:
      return 'starting';
    case Phase.Terminating:
      return 'stopping';
    default:
      return 'ready';
  }
}

/** States list their pods in sorted order and without names; this finds each pod again in the next state. */
class PodNumbers {
  readonly #stepper: Stepper;
  #known: { pod: number; id: number }[] = [];
  #last = 0;

  constructor(stepper: Stepper) {
    this.#stepper = stepper;
  }

  follow(state: State): number[] {
    const { codec } = this.#stepper;
    const pods = [...state.pods.subarray(0, state.count)];
    const numbers = new Array<number>(pods.length).fill(0);
    const sameness: ((old: number, pod: number) => boolean)[] = [
      (old, pod) => old === pod,
      (old, pod) => codec.kind(old) === codec.kind(pod) && codec.node(old) === codec.node(pod),
      (old, pod) => codec.kind(old) === codec.kind(pod) && codec.phase(old) === Phase.Unscheduled,
    ];
    for (const isSame of sameness) {
      pods.forEach((pod, index) => {
        if (numbers[index] !== 0) return;
        const at = this.#known.findIndex((known) => isSame(known.pod, pod));
        if (at >= 0) numbers[index] = this.#known.splice(at, 1)[0]!.id;
      });
    }
    this.#known = pods.map((pod, index) => ({ pod, id: (numbers[index] ||= ++this.#last) }));
    return numbers;
  }
}
