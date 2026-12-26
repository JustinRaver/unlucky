import { NodeFlag, type State, Word } from '../model/state.ts';
import type { Stepper } from '../model/stepper.ts';
import { allowedSize } from '../model/world.ts';
import { ApiError, type KubeObject } from './api.ts';
import type { KwokCluster } from './cluster.ts';
import { type Driver, observe, podsOn } from './driver.ts';
import { isPodReady } from './snapshot.ts';
import { HOLD_SECONDS, MARK } from './stages.ts';

/**
 * Lets everything happen that the story still held back: pods start and stop, Kubernetes notices dead nodes and evicts
 * their pods, finished drains give their node back, autoscalers go back between their limits, and dead nodes return if
 * the options say so. Whatever is stuck after that is stuck for ever.
 */
export class Release {
  readonly #cluster: KwokCluster;
  readonly #driver: Driver;
  readonly #stepper: Stepper;
  readonly #namespaces: ReadonlySet<string>;
  /** Drains with no pod left whose node was not up yet when it became empty. */
  readonly #emptied = new Set<string>();

  constructor(cluster: KwokCluster, driver: Driver, stepper: Stepper, namespaces: ReadonlySet<string>) {
    this.#cluster = cluster;
    this.#driver = driver;
    this.#stepper = stepper;
    this.#namespaces = namespaces;
  }

  async run(last: State): Promise<void> {
    const { world, codec } = this.#stepper;
    const { nodesReturn } = world.options;
    const nodesWith = (flag: number, without = 0) =>
      world.nodes
        .filter((_, node) => {
          const flags = last.head[codec.layout.node + node]!;
          return flags & flag && !(flags & without);
        })
        .map(({ name }) => name);
    for (const workload of world.workloads) {
      const { kind, namespace, name } = workload.spec;
      const now = last.head[codec.offset(workload) + Word.Replicas]!;
      const replicas = allowedSize(workload, now);
      if (replicas !== now) await this.#cluster.api.patch(kind, namespace, name, { spec: { replicas } });
    }
    const down = nodesWith(NodeFlag.Down);
    await this.#driver.silenceAll(nodesWith(NodeFlag.Down, NodeFlag.Detected));
    await this.#openGates(new Set(down));
    // Without any ready node the node controller evicts nothing.
    const { nodes } = await this.#driver.read();
    if (nodes.length > down.length) {
      for (const node of down) {
        const { pods } = await this.#driver.untilQuiet();
        await Promise.all(podsOn(node, pods).map((pod) => this.#driver.tolerateFor(pod, 1)));
        await this.#driver.renewTaint(node);
      }
      await this.#openGates(new Set(down));
    }
    if (!nodesReturn) return;
    for (const node of down) {
      const { pods } = await this.#driver.untilQuiet();
      await this.#driver.bringBack([node], pods);
    }
    await this.#openGates(new Set());
  }

  /** Opens all gates until nothing moves any more. */
  async #openGates(down: ReadonlySet<string>): Promise<void> {
    for (;;) {
      const drains = [...this.#driver.drains.keys()];
      const { pods } = observe(await this.#driver.settle(), this.#namespaces);
      let changes = 0;
      for (const node of drains) if (!this.#driver.drains.has(node)) this.#emptied.add(node);
      for (const node of this.#emptied) {
        if (down.has(node)) continue;
        this.#emptied.delete(node);
        await this.#driver.completeDrain(node, this.#stepper.world.options.drainedNodes);
        changes++;
      }
      // With its node the pods can be gone, too.
      if (changes > 0) continue;
      for (const pod of pods) {
        const isChange = this.#open(pod, down).catch((error: unknown) => {
          if (isGone(pod, error)) return true;
          throw error;
        });
        if (await isChange) changes++;
      }
      if (changes === 0) return;
    }
  }

  async #open(pod: KubeObject, down: ReadonlySet<string>): Promise<boolean> {
    const marks = pod.metadata.annotations ?? {};
    if (marks[MARK.frozen]) return false;
    // Nothing starts on a machine that does not run.
    if (down.has(String(pod.spec?.nodeName))) {
      await this.#driver.annotate(pod, MARK.frozen, 'true');
      return true;
    }
    const mark = pod.metadata.deletionTimestamp ? MARK.finish : MARK.start;
    const isNew = !pod.metadata.deletionTimestamp && isPodReady(pod) && !isAged(pod);
    if (isNew) await this.#driver.age(pod);
    if (!marks[mark]) await this.#driver.annotate(pod, mark, 'true');
    if (pod.spec?.schedulingGates) {
      const path = this.#cluster.api.path('Pod', pod.metadata.namespace!, pod.metadata.name);
      const patch = { spec: { schedulingGates: null } };
      await this.#cluster.api.request('PATCH', path, patch, 'application/merge-patch+json');
    }
    return isNew || !marks[mark] || Boolean(pod.spec?.schedulingGates);
  }
}

/**
 * Opening one gate can make a controller delete a pod that was seen before it, for example an old one when a new one
 * gets ready. Without a node it goes at once; any other pod stays until its kubelet has stopped it, which needs a mark.
 */
function isGone({ spec }: KubeObject, error: unknown): boolean {
  return !spec?.nodeName && error instanceof ApiError && error.status === 404;
}

/** Whether it has been ready for so long that no `minReadySeconds` matters. */
export function isAged({ status }: KubeObject): boolean {
  const conditions = (status?.conditions ?? []) as { type: string; lastTransitionTime: string }[];
  const ready = conditions.find(({ type }) => type === 'Ready');
  return ready !== undefined && Date.now() - Date.parse(ready.lastTransitionTime) > HOLD_SECONDS * 1000;
}
