/**
 * Runs random workloads and events on the model and on a real control plane, and compares every settled state.
 *   node conformance/run.ts [--from 1] [--cases 400] [--clusters 4] [--batch 25] [--case <seed>]
 */
import { parseArgs } from 'node:util';
import { parseManifests } from '../src/manifest/parse.ts';
import { DEFAULT_OPTIONS, EVENT_KINDS } from '../src/model/options.ts';
import { Stepper } from '../src/model/stepper.ts';
import { compileWorld, type World } from '../src/model/world.ts';
import { KUBERNETES_VERSION, KwokCluster } from '../src/replay/cluster.ts';
import { Driver, observe } from '../src/replay/driver.ts';
import type { Everything } from '../src/replay/unfinished.ts';
import { clusterNode, clusterObjects, versionMarks } from '../src/replay/objects.ts';
import {
  comparableBudgets,
  snapshotOfCluster,
  snapshotOfModel,
  type Snapshot,
} from '../src/replay/snapshot.ts';
import { generateCase, type Case, type ClusterEvent } from './generate.ts';
import { Reference } from './reference.ts';

const MAX_MODEL_STATES = 300_000;

const { values } = parseArgs({
  options: {
    from: { type: 'string', default: '1' },
    cases: { type: 'string', default: '400' },
    clusters: { type: 'string', default: '4' },
    batch: { type: 'string', default: '25' },
    case: { type: 'string' },
  },
});

type Outcome = 'same' | 'known' | 'different' | 'too large';

class Running {
  readonly case: Case;
  readonly reference: Reference;
  /** The same with the assumptions of a normal search: controllers finish before anything else happens. */
  readonly strict: Reference;
  strictHolds = true;
  /** The same before the last comparison. */
  strictHeld = true;
  outcome: Outcome | null = null;
  compared = 0;
  /** Settled states that needed a second look; see `compareAll`. */
  late = 0;
  report = '';
  /**
   * Known difference: the controller of budgets does not watch the size of a workload, only its pods. A new size
   * that changes no pod at once leaves the status as it was, computed for the old size.
   */
  hasOldBudget = false;

  /**
   * Known difference: the quota controller adds up the pods of its cache. When it misses a pod that has just been
   * created, it writes a usage that is too low, and the API server lets in more pods than the quota allows.
   */
  exceedsQuota = false;

  /**
   * Known difference: the StatefulSet controller deletes pods by name, without their UID. When its cache still
   * shows the old pod, it deletes the new one that has just taken the name, and that pod starts once more.
   * https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/controller/statefulset/stateful_pod_control.go
   */
  replacesTwice = false;
  stepBegan = new Date();

  get verdictOnDifference(): Outcome {
    return this.hasOldBudget || this.exceedsQuota || this.replacesTwice ? 'known' : 'different';
  }

  constructor(own: Case) {
    this.case = own;
    const manifests = parseManifests([own.file]);
    const rollouts = own.events.filter(({ kind }) => kind === 'rollout' || kind === 'bad-rollout').length;
    const make = (races: boolean) => {
      const options = {
        ...DEFAULT_OPTIONS,
        events: new Set(EVENT_KINDS),
        budget: rollouts,
        failureBudget: 99,
        drainedNodesReturn: false,
        races,
      };
      return new Reference(new Stepper(compileWorld(manifests, manifests.nodes, options)), MAX_MODEL_STATES);
    };
    this.reference = make(true);
    this.strict = make(false);
  }

  get world() {
    return this.reference.stepper.world;
  }

  /** Returns false when the cluster is in a state that the model does not allow. */
  compare(everything: Everything, step: string): boolean {
    const seen = snapshotOfCluster(this.world, observe(everything, new Set([this.case.namespace])));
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
    const allowed = settled.map((state) => snapshotOfModel(this.reference.stepper, state));
    this.report = describe(this, step, seen, allowed);
    this.exceedsQuota = this.world.quotas.some(({ spec }) => {
      const pods = everything.pods.filter(({ metadata }) => metadata.namespace === this.case.namespace);
      return pods.filter(({ metadata }) => !metadata.deletionTimestamp).length > (spec.hard.pods ?? Infinity);
    });
    const withoutBudgets = (snapshot: Snapshot) =>
      snapshot.filter((line) => !line.startsWith('PodDis')).join();
    this.hasOldBudget =
      hasOldBudget(this.world, everything) &&
      allowed.some((own) => withoutBudgets(own) === withoutBudgets(seen));
    return false;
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
  for (const { world } of all) for (const node of world.nodes) await api.create(clusterNode(node));
  // A new node has a taint until it is ready, and a scheduler that sees the taint makes other choices.
  await driver.untilQuiet();
  await Promise.all(
    all.map(async (running) => {
      const { namespace, file } = running.case;
      for (const object of clusterObjects([file])) {
        if (object.kind === 'Node') continue;
        await api.create(object, object.metadata.namespace ?? '');
        if (object.kind === 'Namespace') await untilServiceAccount(cluster, namespace);
      }
    }),
  );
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

/** Whether the status of a budget belongs to another size than the one that its workloads have now. */
function hasOldBudget(
  world: World,
  { budgets, deployments, statefulSets, replicaSets }: Everything,
): boolean {
  const scaled = [...deployments, ...statefulSets, ...replicaSets];
  return comparableBudgets(world).some(({ spec, kinds }) => {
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
    everything.pods.some(
      ({ metadata, spec }) => metadata.namespace === one.case.namespace && !spec?.nodeName,
    );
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
  one.replacesTwice = (await driver.replacedTwice(one.case.namespace, one.stepBegan)).length > 0;
  one.outcome = one.verdictOnDifference;
  if (one.outcome !== 'different') return;
  const history = await driver.history(one.case.namespace);
  one.report += ['', '    what the controllers did:', ...history].join('\n      ');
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
  const { reference, strict, world } = running;
  const { api } = cluster;
  const nodeOf = (node: number) => world.nodes[node]!.name;
  switch (event.kind) {
    case 'drain':
      await driver.drain(nodeOf(event.node));
      break;
    case 'uncordon':
      await driver.uncordon(nodeOf(event.node));
      break;
    case 'node-failure':
      await driver.freeze(nodeOf(event.node), last.pods);
      await driver.silence(nodeOf(event.node));
      break;
    case 'node-back':
      await driver.bringBack(nodeOf(event.node), last.pods);
      break;
    case 'crash': {
      const pods = observe(last, new Set([running.case.namespace])).pods.filter(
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
  reference.apply(event);
  if (running.strictHolds) strict.apply(event);
}

async function main(): Promise<number> {
  const begin = Date.now();
  const seeds = values.case
    ? [Number(values.case)]
    : Array.from({ length: Number(values.cases) }, (_, index) => Number(values.from) + index);
  const cases = seeds.map(generateCase);
  if (values.case) console.log(JSON.stringify(cases[0], null, 1).replaceAll('\\"', '"'));
  const size = Number(values.batch);
  const batches = Array.from({ length: Math.ceil(cases.length / size) }, (_, index) =>
    cases.slice(index * size, (index + 1) * size),
  );
  const results: Running[] = [];
  const errors: string[] = [];
  const workers = Array.from(
    { length: Math.min(Number(values.clusters), batches.length) },
    async (_, index) => {
      // Every batch gets a fresh control plane, so that no case can see the nodes of an earlier one.
      for (let batch = batches.shift(); batch; batch = batches.shift()) {
        const cluster = await KwokCluster.start(`unlucky-conformance-${process.pid}-${index}`, false);
        try {
          results.push(...(await runBatch(cluster, batch)));
        } catch (error) {
          errors.push(`cases ${batch[0]!.seed} to ${batch.at(-1)!.seed}: ${(error as Error).stack}`);
        } finally {
          await cluster?.stop();
        }
      }
    },
  );
  await Promise.all(workers);
  results.sort((a, b) => a.case.seed - b.case.seed);
  const amount = (outcome: Outcome) => results.filter((running) => running.outcome === outcome).length;
  const known = (reason: 'hasOldBudget' | 'exceedsQuota' | 'replacesTwice') =>
    results.filter((running) => running.outcome === 'known' && running[reason]).length;
  for (const { report, outcome } of results) if (outcome === 'different') console.log(`${report}\n`);
  for (const error of errors) console.log(`error in ${error}\n`);
  const compared = results.reduce((sum, running) => sum + running.compared, 0);
  const late = results.reduce((sum, running) => sum + running.late, 0);
  const strict = results.filter((running) => running.outcome === 'same' && running.strictHolds).length;
  const large = results
    .filter((running) => running.outcome === 'too large')
    .map((running) => running.case.seed);
  console.log(
    `Kubernetes ${KUBERNETES_VERSION}: ${results.length} cases, ${compared} settled states compared (${late} after the scheduler looked again), ` +
      `${amount('same')} cases agree (${strict} also without races), ${amount('different')} differ, ` +
      `${amount('known')} show a known difference (${known('hasOldBudget')} an old budget status, ` +
      `${known('exceedsQuota')} a quota that let in too many pods, ${known('replacesTwice')} a pod replaced twice), ` +
      `${large.length} too large for the model${large.length > 0 ? ` (${large.join(', ')})` : ''}, ` +
      `${errors.length} batches with an error, ${((Date.now() - begin) / 1000).toFixed(0)} s`,
  );
  return amount('different') + errors.length > 0 ? 1 : 0;
}

process.exitCode = await main();
