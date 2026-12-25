/**
 * One batch of cases on a control plane of its own, in a thread of its own: a comparison can keep a thread busy
 * for a long time, and the time limits of the other clusters must not run out meanwhile.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { defaultNodes } from '../src/manifest/cluster.ts';
import { parseManifests, type SourceFile } from '../src/manifest/parse.ts';
import { DEFAULT_OPTIONS, EVENT_KINDS } from '../src/model/options.ts';
import { Stepper } from '../src/model/stepper.ts';
import type { State } from '../src/model/state.ts';
import { compileWorld, type World } from '../src/model/world.ts';
import { apply as applyChange } from '../src/model/change.ts';
import { applyManifests } from '../src/replay/apply.ts';
import { applyOver } from '../src/check/change.ts';
import { ApiError, type KubeObject } from '../src/replay/api.ts';
import { KwokCluster } from '../src/replay/cluster.ts';
import { Driver, observe } from '../src/replay/driver.ts';
import { MARK } from '../src/replay/stages.ts';
import { endpointsOf, type Everything } from '../src/replay/unfinished.ts';
import { clusterNode, clusterObjects, versionMarks, pausedDeployments } from '../src/replay/objects.ts';
import {
  comparableBudgets,
  lineOfClusterPod,
  snapshotOfCluster,
  type Snapshot,
} from '../src/replay/snapshot.ts';
import { generateCase, type Case, type ClusterEvent } from './generate.ts';
import { explainDifference, type Known } from './known.ts';
import { endpointLine, Reference, sizeLine } from './reference.ts';

/** After these a workload can have another size; an autoscaler goes back to the size from the manifest at a rollout. */
const CHANGES_SIZE: ReadonlySet<string> = new Set(['scale', 'rollout', 'bad-rollout', 'apply']);

/**
 * The cases share a cluster, so a case can lose all of its nodes while others are still ready, and only without any
 * ready node Kubernetes stops its evictions. This node stands for the others; no pod of a case may go there.
 */
const OUTSIDER = { ...defaultNodes(1, 1)[0]!, name: 'outsider', invented: false };

/** What decides about new pods has to be there before the first one. */
const ADMISSION_KINDS: ReadonlySet<string> = new Set([
  'Namespace',
  'PriorityClass',
  'RuntimeClass',
  'LimitRange',
  'ResourceQuota',
]);

const MAX_MODEL_STATES = 300_000;

export type Outcome = 'same' | 'known' | 'different' | 'too large';

export interface BatchInput {
  cluster: string;
  seeds: number[];
}

export interface CaseResult {
  seed: number;
  outcome: Outcome;
  compared: number;
  late: number;
  /** Agrees also without races. */
  strict: boolean;
  known: Known | null;
  /** What the case applies before its other events. */
  change: 'none' | 'template' | 'other';
  report: string;
}

class Running {
  readonly case: Case;
  reference: Reference;
  /** The same with the assumptions of a normal search: controllers finish before anything else happens. */
  strict: Reference;
  /** The references for the time after the change. */
  readonly #next: { reference: Reference; strict: Reference } | null = null;
  strictHolds = true;
  /** The same before the last comparison. */
  strictHeld = true;
  outcome: Outcome | null = null;
  compared = 0;
  /** Settled states that needed a second look; see `compareAll`. */
  late = 0;
  report = '';
  known: Known | null = null;
  stepBegan = new Date();
  readonly namespaces: ReadonlySet<string>;
  /** The last event and the states of the model before it. */
  last: { event: ClusterEvent; before: State[] } | null = null;
  /** What the last comparison that failed looked at. */
  #failed: { seen: Snapshot; allowed: Snapshot[]; everything: Everything } | null = null;

  constructor(own: Case) {
    this.case = own;
    this.namespaces = new Set(own.namespaces);
    const parse = (file: SourceFile) => {
      const manifests = parseManifests([file]);
      manifests.workloads.forEach((workload, index) => {
        const sizes = own.events.flatMap((event) =>
          event.kind === 'scale' && event.workload === index ? [event.replicas] : [],
        );
        workload.scaledTo = Math.max(0, ...sizes);
      });
      return manifests;
    };
    const old = parse(own.file);
    const manifests = own.changed ? applyOver(old, parse(own.changed)) : old;
    const rollouts = own.events.filter(({ kind }) => kind === 'rollout' || kind === 'bad-rollout').length;
    const make = (races: boolean) => {
      const options = {
        ...DEFAULT_OPTIONS,
        events: new Set(EVENT_KINDS),
        budget: rollouts,
        failureBudget: 99,
        drainedNodes: 'stay' as const,
        races,
      };
      const nodes = [...manifests.nodes, OUTSIDER];
      const world = compileWorld(manifests, nodes, options);
      const referenceTo = (one: World) => new Reference(new Stepper(one), MAX_MODEL_STATES, true);
      return { now: referenceTo(world.before?.world ?? world), next: world.before && referenceTo(world) };
    };
    const [reference, strict] = [make(true), make(false)];
    this.reference = reference.now;
    this.strict = strict.now;
    if (reference.next && strict.next) this.#next = { reference: reference.next, strict: strict.next };
  }

  /** From now on the numbers of the new manifests count. */
  beginChange(): void {
    const { reference, strict } = this.#next!;
    reference.follow(this.reference);
    strict.follow(this.strict);
    this.reference = reference;
    this.strict = strict;
  }

  get change(): CaseResult['change'] {
    if (!this.case.changed) return 'none';
    const { workloads } = (this.#next ?? this).reference.stepper.world;
    return workloads.some(({ spec }) => spec.oldTemplate) ? 'template' : 'other';
  }

  get world() {
    return this.reference.stepper.world;
  }

  /** Returns false when the cluster is in a state that the model does not allow. */
  compare(everything: Everything, step: string): boolean {
    const observed = observe(everything, this.namespaces);
    const seen = [
      ...snapshotOfCluster(this.world, observed),
      ...this.#endpointLines(everything),
      ...this.#sizeLines(observed.replicaSets),
    ].sort();
    this.strictHeld = this.strictHolds;
    if (this.strictHolds) {
      const before = this.strict.possible;
      this.strictHolds = this.strict.settle() !== null && this.strict.keep(seen) > 0;
      if (!this.strictHolds) this.strict.possible = before;
    }
    const settled = this.reference.settle();
    if (settled === null) {
      this.outcome = 'too large';
      return true;
    }
    if (this.reference.keep(seen) > 0) {
      this.compared++;
      return true;
    }
    this.reference.possible = settled;
    const allowed = settled.map((state) => this.reference.snapshot(state));
    this.report = describe(this, step, seen, allowed);
    this.#failed = { seen, allowed, everything };
    return false;
  }

  explain(replacedTwice: ReadonlySet<string>): Known | null {
    const { seen, allowed, everything } = this.#failed!;
    const oldBudgets = oldBudgetsOf(this.world, everything);
    const { last } = this;
    const again = (settle: (before: State[], event: ClusterEvent) => Snapshot[] | null) => () =>
      (last && settle(last.before, last.event)) ?? [];
    return explainDifference(seen, allowed, {
      oldBudgets,
      withOldBudgets: this.#withOldBudgets(oldBudgets),
      exceedsQuota: this.#exceedsQuota(everything),
      replacedTwice,
      placedAfterTaint: this.#placedAfterTaint(everything),
      oneByOne: again((before, event) => this.reference.settleOneByOne(before, event)),
      withEarlyQuota: again((before, event) => this.reference.settleWithEarlyQuota(before, event)),
      withOldAvailability: again((before, event) => this.reference.settleWithOldAvailability(before, event)),
    });
  }

  /** What a drain does or does not do while the status of a budget is old. */
  #withOldBudgets(names: ReadonlySet<string>): Snapshot[] {
    if (!this.last || names.size === 0) return [];
    const { event, before } = this.last;
    if (!CHANGES_SIZE.has(event.kind)) return [];
    const budgets = [...this.world.budgets.keys()].filter((index) =>
      names.has(this.world.budgets[index]!.spec.name),
    );
    return this.reference.settleWithOldBudgets(before, event, budgets) ?? [];
  }

  #placedAfterTaint(everything: Everything): Snapshot {
    const observed = observe(everything, this.namespaces);
    const taintedAt = new Map(
      everything.nodes.map(({ metadata, spec }) => {
        const taints = (spec?.taints ?? []) as { key: string; timeAdded?: string }[];
        const times = taints.filter(({ key }) => key === 'node.kubernetes.io/unreachable');
        return [metadata.name, Math.min(...times.map(({ timeAdded }) => Date.parse(timeAdded ?? '')))];
      }),
    );
    return observed.pods.flatMap((pod) => {
      const { creationTimestamp, deletionTimestamp } = pod.metadata;
      const since = taintedAt.get(String(pod.spec?.nodeName)) ?? NaN;
      if (!deletionTimestamp || !(Date.parse(creationTimestamp!) >= since)) return [];
      return lineOfClusterPod(this.world, observed, pod) ?? [];
    });
  }

  #endpointLines({ endpointSlices }: Everything): string[] {
    return this.world.services.map(({ spec }) => {
      const ready = endpointsOf(endpointSlices, spec).filter(({ conditions }) => conditions.ready);
      return endpointLine(spec.name, ready.length);
    });
  }

  #sizeLines(replicaSets: KubeObject[]): string[] {
    return replicaSets.flatMap(({ metadata, spec }) => {
      const size = Number(spec?.replicas);
      const owner = metadata.ownerReferences?.[0]?.name;
      const own = this.world.workloads.find(
        ({ spec: { kind, name, namespace } }) =>
          kind === 'Deployment' && name === owner && namespace === metadata.namespace,
      );
      if (!own || size === 0) return [];
      const { metadata: marks } = spec!.template as KubeObject;
      return sizeLine(own.spec.title, Number(marks.annotations?.[MARK.revision] ?? 0), size);
    });
  }

  #exceedsQuota({ pods }: Everything): boolean {
    const { quotas, kinds, resourceNames } = this.world;
    return quotas.some(({ spec: { namespace, hard } }) =>
      resourceNames.some((name, resource) => {
        const living = pods.filter(
          ({ metadata }) => metadata.namespace === namespace && !metadata.deletionTimestamp,
        );
        const used = living.reduce((sum, { metadata }) => {
          const revision = Number(metadata.annotations?.[MARK.revision] ?? 0);
          const own = kinds.find(
            (kind) =>
              this.world.workloads[kind.workload]!.spec.name === metadata.labels?.app &&
              kind.revision === revision,
          );
          return sum + (own?.pod.requests[resource] ?? 0);
        }, 0);
        return used > (hard[name] ?? Infinity);
      }),
    );
  }
}

function describe(running: Running, step: string, seen: Snapshot, allowed: Snapshot[]): string {
  const distinct = [...new Set(allowed.map((snapshot) => snapshot.join('\n      ')))];
  return [
    `case ${running.case.seed} differs after ${step}`,
    `    Kubernetes:\n      ${seen.join('\n      ')}`,
    ...distinct
      .slice(0, 3)
      .map((text, index) => `    model, ${index + 1} of ${distinct.length}:\n      ${text}`),
  ].join('\n');
}

async function runBatch(cluster: KwokCluster, batch: Case[]): Promise<Running[]> {
  const { api } = cluster;
  const driver = new Driver(cluster, false);
  const all = batch.map((own) => new Running(own));
  const own = all.flatMap(({ world }) => world.nodes).filter(({ name }) => name !== OUTSIDER.name);
  for (const node of [...own, OUTSIDER]) await api.create(clusterNode(node));
  // A new node has a taint until it is ready, and a scheduler that sees the taint makes other choices.
  await driver.untilQuiet();
  const createAll = async (running: Running, isWanted: (kind: string) => boolean) => {
    for (const object of clusterObjects([running.case.file])) {
      if (object.kind === 'Node' || !isWanted(object.kind!)) continue;
      const { name, namespace = '' } = object.metadata;
      await api.create(object, namespace).catch((error: unknown) => {
        // A controller tries again when the API server refuses a pod (403 for a quota, 422 for a request above the
        // limit); a Pod without a controller just does not exist.
        const isRefused =
          object.kind === 'Pod' && error instanceof ApiError && [403, 422].includes(error.status);
        if (!isRefused) throw error;
        running.reference.refuse(name);
        running.strict.refuse(name);
      });
      if (object.kind === 'Namespace') await untilServiceAccount(cluster, name);
    }
  };
  // The API server lets every pod in until the controller has written the limits into the status of a new quota.
  const isFirst = (kind: string) => ADMISSION_KINDS.has(kind);
  await Promise.all(all.map((running) => createAll(running, isFirst)));
  await driver.untilQuiet();
  await Promise.all(all.map((running) => createAll(running, (kind) => !isFirst(kind))));
  await driver.untilQuiet();
  await driver.pause(batch.flatMap(({ file }) => pausedDeployments([file])));
  let everything = await compareAll(driver, all, () => 'the start');

  const steps = Math.max(...batch.map(({ events }) => events.length));
  for (let step = 0; step < steps; step++) {
    const active = all.filter((running) => running.outcome === null && step < running.case.events.length);
    if (active.length === 0) break;
    const last = everything;
    for (const running of active) running.stepBegan = new Date();
    await Promise.all(
      active.map((running) => applyEvent(cluster, driver, running, running.case.events[step]!, last)),
    );
    everything = await compareAll(driver, active, ({ case: { events } }) =>
      events
        .slice(0, step + 1)
        .map((event) => JSON.stringify(event))
        .join(', '),
    );
  }
  for (const running of all) running.outcome ??= 'same';
  return all;
}

/** Budgets whose status belongs to another size than the one that their workloads have now. */
function oldBudgetsOf(
  world: World,
  { budgets, deployments, statefulSets, replicaSets }: Everything,
): Set<string> {
  const scaled = [...deployments, ...statefulSets, ...replicaSets];
  const old = comparableBudgets(world).filter(({ spec, kinds }) => {
    if (spec.maxUnavailable === null && !spec.minAvailable?.percent) return false;
    const own = world.workloads.filter(({ index }) =>
      world.kinds.some(({ workload }, kind) => workload === index && kinds[kind] === 1),
    );
    const size = own.reduce((total, { spec: { kind, namespace, name } }) => {
      const object = scaled.find(
        (one) => one.kind === kind && one.metadata.namespace === namespace && one.metadata.name === name,
      );
      return total + Number(object?.spec?.replicas ?? 0);
    }, 0);
    const budget = budgets.find(
      ({ metadata }) => metadata.namespace === spec.namespace && metadata.name === spec.name,
    );
    return Number(budget?.status?.expectedPods ?? 0) !== size;
  });
  return new Set(old.map(({ spec }) => spec.name));
}

/**
 * The scheduler can leave a pod waiting that has a place, because it overlooked the event that made room. It
 * notices that later by itself, so a case that differs gets a second look after that.
 */
async function compareAll(
  driver: Driver,
  running: Running[],
  nameOf: (running: Running) => string,
): Promise<Everything> {
  let everything = await driver.settle();
  const differing = running.filter((one) => !one.compare(everything, nameOf(one)));
  if (differing.length === 0) return everything;
  const isWaiting = (one: Running) =>
    everything.pods.some(({ metadata, spec }) => one.namespaces.has(metadata.namespace!) && !spec?.nodeName);
  const mayBeLate = differing.filter(isWaiting);
  for (const one of differing) if (!mayBeLate.includes(one)) await conclude(driver, one);
  if (mayBeLate.length === 0) return everything;
  for (const one of mayBeLate) one.strictHolds = one.strictHeld;
  await driver.untilSchedulerRetries();
  everything = await driver.settle();
  for (const one of mayBeLate) {
    if (one.compare(everything, nameOf(one))) {
      one.late++;
      one.report = '';
    } else {
      await conclude(driver, one);
    }
  }
  return everything;
}

async function conclude(driver: Driver, one: Running): Promise<void> {
  // Pods of other controllers never use a name again, so this can only be a pod of a StatefulSet.
  const twice = await Promise.all(
    [...one.namespaces].map((namespace) => driver.replacedTwice(namespace, one.stepBegan)),
  );
  one.known = one.explain(new Set(twice.flat()));
  one.outcome = one.known ? 'known' : 'different';
  if (one.known) return;
  const history = await Promise.all([...one.namespaces].map((namespace) => driver.history(namespace)));
  one.report += ['', '    what the controllers did:', ...history.flat().sort()].join('\n      ');
}

async function untilServiceAccount(cluster: KwokCluster, namespace: string): Promise<void> {
  const end = Date.now() + 30_000;
  while ((await cluster.api.list('ServiceAccount', namespace)).length === 0) {
    if (Date.now() > end) throw new Error(`namespace ${namespace} has no service account after 30 s`);
  }
}

async function applyEvent(
  cluster: KwokCluster,
  driver: Driver,
  running: Running,
  event: ClusterEvent,
  last: Everything,
): Promise<void> {
  if (event.kind === 'apply') running.beginChange();
  const { reference, strict, world } = running;
  const { api } = cluster;
  const nodeOf = (node: number) => world.nodes[node]!.name;
  switch (event.kind) {
    case 'drain':
      await driver.drain(nodeOf(event.node));
      break;
    case 'apply': {
      const { file, changed } = running.case;
      const [state] = reference.possible;
      const after = applyChange(reference.stepper, world.before!, state!);
      await applyManifests(cluster, driver, reference.stepper, after, {
        files: [changed!],
        oldFiles: [file],
        namespaces: running.namespaces,
        gated: false,
      });
      break;
    }
    case 'uncordon':
      await driver.uncordon(nodeOf(event.node));
      break;
    case 'node-failure':
      for (const node of event.nodes) await driver.freeze(nodeOf(node), last.pods);
      await Promise.all(event.nodes.map((node) => driver.silence(nodeOf(node))));
      break;
    case 'node-back':
      await driver.bringBack(event.nodes.map(nodeOf), last.pods);
      break;
    case 'crash': {
      const pods = observe(last, running.namespaces).pods.filter(
        ({ metadata, status }) =>
          metadata.labels?.app === `w${event.workload}` &&
          status?.phase === 'Running' &&
          !metadata.annotations?.['unlucky.dev/frozen'],
      );
      if (pods[0]) await driver.crash(pods[0]);
      break;
    }
    case 'scale': {
      const { spec } = world.workloads[event.workload]!;
      await api.patch(spec.kind, spec.namespace, spec.name, { spec: { replicas: event.replicas } });
      break;
    }
    default: {
      const { spec, autoscaler } = world.workloads[event.workload]!;
      const revision = reference.nextRevision(event);
      if (revision === null) return;
      const template = { metadata: { annotations: versionMarks(revision, event.kind === 'bad-rollout') } };
      const replicas =
        event.kind !== 'revert' && autoscaler && spec.replicasInManifest ? { replicas: spec.replicas } : {};
      await api.patch(spec.kind, spec.namespace, spec.name, { spec: { template, ...replicas } });
    }
  }
  running.last = { event, before: reference.possible };
  reference.apply(event);
  if (running.strictHolds) strict.apply(event);
}

function resultOf(running: Running): CaseResult {
  const { outcome, compared, late, strictHolds, known, change, report } = running;
  const { seed } = running.case;
  return {
    seed,
    outcome: outcome!,
    compared,
    late,
    strict: strictHolds,
    known,
    change,
    report,
  };
}

const { cluster: name, seeds } = workerData as BatchInput;
// Every batch gets a fresh control plane, so that no case can see the nodes of an earlier one.
const cluster = await KwokCluster.start(name, false);
try {
  parentPort!.postMessage((await runBatch(cluster, seeds.map(generateCase))).map(resultOf));
} finally {
  await cluster.stop();
}
