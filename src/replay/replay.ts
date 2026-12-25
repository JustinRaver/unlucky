import type { Way } from '../check/ways.ts';
import type { SourceFile } from '../manifest/parse.ts';
import { readyEndpoints } from '../model/goals.ts';
import { NodeFlag, Phase, type State } from '../model/state.ts';
import type { Stepper } from '../model/stepper.ts';
import { isController, Step } from '../model/steps.ts';
import { allowedSize, kindOf, type ModelService, type ModelWorkload, realKind } from '../model/world.ts';
import { count, Narrator } from '../report/words.ts';
import type { TraceStep } from '../search/trace.ts';
import type { KubeObject } from './api.ts';
import type { KwokCluster } from './cluster.ts';
import { applyManifests, WORKLOAD_KINDS, workloadOf } from './apply.ts';
import { Driver, observe, podsOn } from './driver.ts';
import { clusterNode, clusterObjects, pausedDeployments, relaxPod, versionMarks } from './objects.ts';
import { isBoundAtBirth, isByOrdinal, placementOrder } from './order.ts';
import { isAged, Release } from './release.ts';
import {
  isPodReady,
  lineOfClusterPod,
  lineOfModelPod,
  type Observed,
  sameSnapshot,
  snapshotOfCluster,
  snapshotOfModel,
} from './snapshot.ts';
import { GATE, MARK } from './stages.ts';
import { endpointsOf, type Everything } from './unfinished.ts';

/** A real controller decided something by chance that the replay cannot steer, so the story cannot be repeated. */
export class OtherChoice extends Error {}

class MissingPod extends Error {}

const RANDOM_PODS =
  'a rollout of a DaemonSet takes its pods in random order, and here it took others than in this story';
const DELETED_NODE =
  'pods with this nodeName belong to a deleted node, so the controllers create and delete them for ever';
const QUOTA_RACE =
  'a quota has room for only some of the pods that several controllers want, and others got in than in this story';

export interface ReplayStep {
  text: string;
  /** Whether the cluster and the model agree after it; `null` where the model is between two steps. */
  same: boolean | null;
}

export interface ReplayResult {
  steps: ReplayStep[];
  /** What differs at the first step that is not the same: lines of only one side. */
  difference: { onlyInCluster: string[]; onlyInModel: string[] } | null;
  /** What the cluster shows at the end, after every pod may start and every drain tried again. */
  ending: string;
  reproduced: boolean;
}

/** Repeats one way on a cluster with gates, and compares the states wherever the controllers are at rest. */
export class Replay {
  readonly #cluster: KwokCluster;
  readonly #driver: Driver;
  readonly #stepper: Stepper;
  readonly #way: Way;
  readonly #files: SourceFile[];
  /** What runs before the change that the story begins with; `null` when there is none. */
  readonly #oldFiles: SourceFile[] | null;
  readonly #namespaces: ReadonlySet<string>;

  constructor(cluster: KwokCluster, way: Way, files: SourceFile[], oldFiles: SourceFile[] = []) {
    this.#cluster = cluster;
    this.#driver = new Driver(cluster, true);
    this.#stepper = way.stepper;
    this.#way = way;
    this.#files = files;
    this.#oldFiles = way.stepper.world.before ? oldFiles : null;
    this.#namespaces = new Set(way.stepper.world.workloads.map(({ spec }) => spec.namespace));
  }

  async run(onStep: (step: ReplayStep) => void): Promise<ReplayResult> {
    const { trace } = this.#way;
    const narrator = new Narrator(this.#stepper);
    const steps: ReplayStep[] = [];
    let difference: ReplayResult['difference'] = null;
    const report = (step: ReplayStep) => {
      steps.push(step);
      onStep(step);
    };

    const isShort = this.#isQuotaShort(trace.start);
    await this.#start(trace.start).catch((error: unknown) => {
      throw isShort && error instanceof MissingPod ? new OtherChoice(QUOTA_RACE) : error;
    });
    difference = this.#oldFiles
      ? await this.#compare(trace.start, (line) => !this.#dependsOnChange(line))
      : ((await this.#compare(trace.start)) ?? (await this.#compareReady(trace.start)));
    if (isShort && difference) throw new OtherChoice(QUOTA_RACE);
    report({ text: 'the cluster runs all pods as in the first state', same: difference === null });
    // The first of the steps so far is the start.
    const hadRace = () =>
      hasQuotaRace(
        this.#stepper,
        [trace.start, ...trace.steps.map(({ after }) => after)].slice(0, steps.length),
      );
    let before = trace.start;
    for (let index = 0; index < trace.steps.length && !difference; index++) {
      const step = trace.steps[index]!;
      if (!isController(step.step)) await this.#steerDeletions(before, trace.steps.slice(index));
      await this.#act(before, step).catch((error: unknown) => {
        throw error instanceof MissingPod && hadRace() ? new OtherChoice(QUOTA_RACE) : error;
      });
      const isAtRest = this.#isAtRest(step.after);
      if (isAtRest) difference = await this.#compare(step.after);
      if (difference && isOtherDaemonPod(difference, trace.steps.slice(0, index + 1))) {
        throw new OtherChoice(RANDOM_PODS);
      }
      report({ text: narrator.tell(before, step).text, same: isAtRest ? difference === null : null });
      before = step.after;
    }
    const end = difference ? { ending: '', reproduced: false } : await this.#ending();
    if (!end.reproduced && hadRace()) throw new OtherChoice(QUOTA_RACE);
    return { steps, difference, ...end };
  }

  /** Whether a quota keeps some pods out already at the start. */
  #isQuotaShort(state: State): boolean {
    const narrator = new Narrator(this.#stepper);
    const pods = Array.from(state.pods.subarray(0, state.count));
    return this.#stepper.world.workloads.some(
      (workload) =>
        workload.quotas.length > 0 &&
        pods.filter((pod) => this.#stepper.workloadOf(pod) === workload).length <
          narrator.wantedReplicas(state, workload),
    );
  }

  /** Real controllers never stop half-way, so a state in which one still has work cannot be compared. */
  #isAtRest(state: State): boolean {
    const stepper = this.#stepper;
    for (const pod of state.pods.subarray(0, state.count)) {
      if (stepper.codec.phase(pod) === Phase.Unscheduled && isBoundAtBirth(this.#stepper, pod)) return false;
    }
    stepper.current.copyFrom(state);
    stepper.expandControllers(() => {});
    return stepper.steps === 0;
  }

  /** Creates the objects, and places and starts the pods as the first state of the trace says. */
  async #start(state: State): Promise<void> {
    const { api } = this.#cluster;
    const { world, codec } = this.#stepper;
    for (const node of world.nodes) await api.create(clusterNode(node, world.resourceNames));
    await this.#driver.untilQuiet();
    const files = this.#oldFiles ?? this.#files;
    const objects = clusterObjects(files, { gated: true });
    const existing = new Set((await api.list('Namespace')).map(({ metadata }) => metadata.name));
    for (const name of this.#namespaces) {
      if (existing.has(name)) continue;
      const own = [...objects, ...clusterObjects(this.#files)].find(
        ({ kind, metadata }) => kind === 'Namespace' && metadata.name === name,
      );
      await api.create(own ?? { apiVersion: 'v1', kind: 'Namespace', metadata: { name } });
    }
    await this.#untilServiceAccounts();
    // Before a change some pods can wait for a node; the change may give them one.
    const running = this.#stepper.newState();
    running.copyFrom(state);
    const waiting: number[] = [];
    for (let i = running.count - 1; i >= 0; i--) {
      if (codec.phase(running.pods[i]!) !== Phase.Unscheduled) continue;
      waiting.push(running.pods[i]!);
      running.removeAt(i);
    }
    const order = placementOrder(this.#stepper, running);
    const byOrdinal = isByOrdinal(this.#stepper, order, waiting);
    const adopting: KubeObject[] = [];
    const later = new Map<ModelWorkload, KubeObject>();
    const own = new Set(
      world.workloads.map(({ spec }) => `${realKind(spec)}/${spec.namespace}/${spec.name}`),
    );
    for (const object of objects) {
      const namespace = object.metadata.namespace ?? 'default';
      if (object.kind === 'Namespace' || object.kind === 'Node') continue;
      // The replay sets the size itself where the autoscaler would do it at a time of its own.
      if (object.kind === 'HorizontalPodAutoscaler') continue;
      if (object.kind === 'PriorityClass' || object.kind === 'RuntimeClass') {
        await api.create(object);
        continue;
      }
      if (!this.#namespaces.has(namespace)) continue;
      const workload = workloadOf(world, object);
      if (!workload && WORKLOAD_KINDS.has(object.kind!)) continue;
      if (workload && ('replicas' in object.spec! || workload.autoscaler)) {
        object.spec!.replicas = new Narrator(this.#stepper).wantedReplicas(state, workload);
      }
      if (workload) {
        const pod = (object.kind === 'Pod' ? object : object.spec!.template) as KubeObject;
        relaxPod(pod.spec!, workload.spec.oldTemplate ?? workload.spec.template, world.nodes);
      }
      if (!byOrdinal && object.kind === 'StatefulSet' && object.spec!.podManagementPolicy !== 'Parallel') {
        adopting.push(structuredClone(object));
        object.spec!.podManagementPolicy = 'Parallel';
      }
      if (workload) later.set(workload, object);
      else await api.create(object, namespace);
    }
    if (own.size === 0) return;
    // A StatefulSet creates a pod only when the one before is ready, so place and start one after the other.
    // A pod with `nodeName` is there as soon as its workload is, so each workload comes when its first pod is next.
    const createWorkload = async (workload: ModelWorkload) => {
      const object = later.get(workload);
      if (later.delete(workload)) await api.create(object!, workload.spec.namespace);
    };
    // The API server lets every pod in until the controller has written the limits into the status of a new quota.
    await this.#driver.untilQuiet();
    // Nobody creates a Pod again that a quota refused, so these come before the controllers can take the room.
    for (const pod of order) {
      const workload = this.#stepper.workloadOf(pod);
      if (
        realKind(workload.spec) === 'Pod' &&
        workload.quotas.length > 0 &&
        !isBoundAtBirth(this.#stepper, pod)
      )
        await createWorkload(workload);
    }
    for (const pod of order) {
      await createWorkload(this.#stepper.workloadOf(pod));
      const target = this.#stepper.workloadOf(pod).spec.kind === 'DaemonSet' ? codec.node(pod) : -1;
      const created = codec.pack(codec.kind(pod), target, Phase.Unscheduled);
      if (!isBoundAtBirth(this.#stepper, pod)) await this.#place(created, codec.node(pod));
      await this.#markPod(codec.pack(codec.kind(pod), codec.node(pod), Phase.Bound), MARK.start);
      if (this.#stepper.workloadOf(pod).spec.minReadySeconds > 0)
        await this.#age(codec.withPhase(pod, Phase.Ready));
    }
    for (const workload of [...later.keys()]) await createWorkload(workload);
    await this.#driver.untilQuiet();
    for (const set of adopting) await this.#adopt(set);
    await this.#driver.untilQuiet();
    await this.#driver.pause(
      pausedDeployments(files).filter(({ metadata: { namespace = 'default', name } }) =>
        own.has(`Deployment/${namespace}/${name}`),
      ),
    );
  }

  /** Whether the model shows it with the rules of the new manifests, also in the state before them. */
  #dependsOnChange(line: string): boolean {
    const { workloads, before } = this.#stepper.world;
    const isNew = ({ spec, index }: ModelWorkload) =>
      !before!.workloads.includes(index) && line.startsWith(`${spec.kind}/${spec.title} wants `);
    return line.startsWith('PodDisruptionBudget/') || workloads.some(isNew);
  }

  /** The garbage collector of pods deletes what is on a node that does not exist, and the owner replaces it. */
  #isLoop(drained: number): boolean {
    const { nodes, workloads, options } = this.#stepper.world;
    const name = nodes[drained]!.name;
    return options.drainedNodes === 'leave' && workloads.some(({ spec }) => spec.template.nodeName === name);
  }

  /** Puts a StatefulSet with the wanted policy in the place of a parallel one; it takes over the pods. */
  async #adopt(set: KubeObject): Promise<void> {
    const { api } = this.#cluster;
    const { namespace = 'default', name } = set.metadata;
    await api.request('DELETE', api.path('StatefulSet', namespace, name), { propagationPolicy: 'Orphan' });
    const end = Date.now() + 30_000;
    while ((await api.list('StatefulSet', namespace)).some(({ metadata }) => metadata.name === name)) {
      if (Date.now() > end) throw new Error(`StatefulSet ${namespace}/${name} still exists after 30 s`);
    }
    await api.create(set, namespace);
  }

  async #untilServiceAccounts(): Promise<void> {
    const end = Date.now() + 30_000;
    for (const namespace of this.#namespaces) {
      while ((await this.#cluster.api.list('ServiceAccount', namespace)).length === 0) {
        if (Date.now() > end) throw new Error(`namespace ${namespace} has no service account after 30 s`);
      }
    }
  }

  async #act(before: State, { step, subject, detail, after }: TraceStep): Promise<void> {
    const { world, codec } = this.#stepper;
    const { api } = this.#cluster;
    const nodeName = (node: number) => world.nodes[node]!.name;
    const changed = (flag: number) =>
      world.nodes
        .map((_, node) => node)
        .filter(
          (node) => (before.head[codec.layout.node + node]! ^ after.head[codec.layout.node + node]!) & flag,
        );
    switch (step) {
      case Step.Apply:
        await applyManifests(this.#cluster, this.#driver, this.#stepper, after, {
          files: this.#files,
          oldFiles: this.#oldFiles!,
          namespaces: this.#namespaces,
          gated: true,
        });
        for (const namespace of this.#namespaces) await this.#driver.touchBudgets(namespace);
        return;
      case Step.Rollout:
      case Step.BadRollout:
      case Step.Revert: {
        const { spec, autoscaler } = world.workloads[subject]!;
        const template = { metadata: { annotations: versionMarks(detail, step === Step.BadRollout) } };
        const resets = step !== Step.Revert && autoscaler && spec.replicasInManifest;
        const patch = { spec: { template, ...(resets ? { replicas: spec.replicas } : {}) } };
        await api.patch(spec.kind, spec.namespace, spec.name, patch);
        return;
      }
      case Step.ScaleDown:
      case Step.ScaleUp:
      case Step.AutoscalerRestores: {
        const { spec } = world.workloads[subject]!;
        await api.patch(spec.kind, spec.namespace, spec.name, { spec: { replicas: detail } });
        return this.#driver.touchBudgets(spec.namespace);
      }
      case Step.Drain:
        return this.#driver.drain(nodeName(subject));
      case Step.DrainDone:
        if (this.#isLoop(subject)) throw new OtherChoice(DELETED_NODE);
        return this.#driver.completeDrain(nodeName(subject), world.options.drainedNodes);
      case Step.NodeFailure:
      case Step.ZoneFailure: {
        const { pods } = await this.#driver.untilQuiet();
        for (const node of changed(NodeFlag.Down)) await this.#driver.freeze(nodeName(node), pods);
        return;
      }
      case Step.NodeDetected:
        return this.#driver.silenceAll(changed(NodeFlag.Detected).map(nodeName));
      case Step.TaintEviction:
        return this.#endWait(nodeName(subject), detail);
      case Step.NodeBack: {
        const { pods } = await this.#driver.untilQuiet();
        return this.#driver.bringBack(changed(NodeFlag.Down).map(nodeName), pods);
      }
      case Step.Crash:
        return this.#driver.crash(await this.#findPod(subject));
      case Step.PodStarted:
      case Step.PodReady:
        return this.#markPod(subject, MARK.start);
      case Step.PodGone:
        return this.#markPod(subject, MARK.finish);
      case Step.Evict: {
        const pod = await this.#findPod(subject);
        const { status, message } = await this.#driver.evict(pod);
        if (status !== 201)
          throw new Error(`the API server refuses the eviction of ${pod.metadata.name}: ${message}`);
        return;
      }
      case Step.Schedule:
        if (isBoundAtBirth(this.#stepper, subject)) return;
        if (await this.#hasMoved(subject, detail)) return;
        return this.#place(subject, detail);
      case Step.Preempt:
        return this.#place(subject, detail);
      case Step.PodAvailable:
        return this.#age(subject);
      case Step.SyncDeployment:
      case Step.DeletePods:
      case Step.CreatePods:
      case Step.SyncStatefulSet:
      case Step.SyncDaemonSet:
      case Step.SyncBudget:
        return;
    }
  }

  /** After a preemption the pod has no gate any more, so it takes the node as soon as its victims are gone. */
  async #hasMoved(pod: number, node: number): Promise<boolean> {
    const { codec } = this.#stepper;
    const isNominated = codec.node(pod) >= 0 && this.#stepper.workloadOf(pod).spec.kind !== 'DaemonSet';
    if (!isNominated) return false;
    const everything = await this.#atRest();
    const placed = codec.pack(codec.kind(pod), node, Phase.Bound);
    return this.#matching(everything, pod).length === 0 && this.#matching(everything, placed).length > 0;
  }

  /** The real scheduler decides; a strong preference makes it take the node of the trace if it may. */
  async #place(pod: number, node: number): Promise<void> {
    const { metadata, spec } = await this.#findPod(pod);
    if (!((spec?.schedulingGates ?? []) as { name: string }[]).some(({ name }) => name === GATE)) return;
    const affinity = structuredClone(spec?.affinity ?? {}) as { nodeAffinity?: Record<string, unknown> };
    const preference = {
      matchFields: [
        { key: 'metadata.name', operator: 'In', values: [this.#stepper.world.nodes[node]!.name] },
      ],
    };
    affinity.nodeAffinity = {
      ...affinity.nodeAffinity,
      preferredDuringSchedulingIgnoredDuringExecution: [{ weight: 100, preference }],
    };
    const patch = { spec: { affinity, schedulingGates: null } };
    const path = this.#cluster.api.path('Pod', metadata.namespace!, metadata.name);
    await this.#cluster.api.request('PATCH', path, patch, 'application/merge-patch+json');
  }

  /**
   * Among equal pods a ReplicaSet picks its victims by age, which the trace leaves open. The cost annotation
   * tells it which ones the trace means: https://kubernetes.io/docs/concepts/workloads/controllers/replicaset/#pod-deletion-cost
   */
  async #steerDeletions(before: State, steps: TraceStep[]): Promise<void> {
    const end = steps.findIndex(({ step }, index) => index > 0 && !isController(step));
    const next = end < 0 ? steps : steps.slice(0, end);
    const victims = next.filter(({ step }) => step === Step.DeletePods).flatMap((step) => step.victims);
    const existing = Array.from(before.pods.subarray(0, before.count));
    const everything = victims.length > 0 ? await this.#driver.untilQuiet() : null;
    const taken = new Set<string>();
    for (const victim of victims) {
      if (!existing.includes(victim) || this.#stepper.codec.phase(victim) === Phase.Unscheduled) continue;
      const pod = this.#matching(everything!, victim).find(({ metadata }) => !taken.has(metadata.uid!));
      if (!pod) continue;
      taken.add(pod.metadata.uid!);
      await this.#driver.annotate(pod, 'controller.kubernetes.io/pod-deletion-cost', '-1000');
    }
  }

  /** A wait that has begun only gets longer (taint_eviction.go processPodOnNode), so it has to begin again. */
  async #endWait(node: string, seconds: number): Promise<void> {
    const everything = await this.#driver.untilQuiet();
    const observed = observe(everything, this.#namespaces);
    const leaving = this.#stepper.world.workloads.flatMap((workload) =>
      this.#podsOf(workload, observed).filter((pod) => {
        const revision = Number(pod.metadata.annotations?.[MARK.revision] ?? 0);
        return this.#stepper.world.kinds[kindOf(workload, revision)]!.pod.unreachableSeconds === seconds;
      }),
    );
    await Promise.all(podsOn(node, leaving).map((pod) => this.#driver.tolerateFor(pod, 1)));
    await this.#driver.renewTaint(node);
  }

  async #markPod(pod: number, mark: string): Promise<void> {
    await this.#driver.annotate(await this.#findPod(pod), mark, 'true');
  }

  /** Lets one of the pods that have just become ready count as available. */
  async #age(pod: number): Promise<void> {
    const ready = this.#matching(await this.#atRest(), pod).find((candidate) => !isAged(candidate));
    if (!ready)
      throw new MissingPod(`the cluster has no "${lineOfModelPod(this.#stepper, pod)}" that is new`);
    await this.#driver.age(ready);
  }

  /** A real pod that looks like the one of the trace. */
  async #findPod(pod: number): Promise<KubeObject> {
    const everything = await this.#atRest();
    const [found] = this.#matching(everything, pod);
    if (!found) throw new MissingPod(`the cluster has no "${lineOfModelPod(this.#stepper, pod)}"`);
    return found;
  }

  #matching(everything: Everything, pod: number): KubeObject[] {
    const { world } = this.#stepper;
    const observed = observe(everything, this.#namespaces);
    const line = lineOfModelPod(this.#stepper, pod);
    return observed.pods.filter((candidate) => lineOfClusterPod(world, observed, candidate) === line);
  }

  /** The model forgets a terminating pod when nothing can notice it, so the cluster may finish these at once. */
  async #atRest(): Promise<Everything> {
    for (;;) {
      const everything = await this.#driver.untilQuiet();
      const observed = observe(everything, this.#namespaces);
      const forgotten = observed.pods.filter(
        (pod) =>
          pod.metadata.deletionTimestamp &&
          !pod.metadata.annotations?.[MARK.finish] &&
          !pod.metadata.annotations?.[MARK.frozen] &&
          lineOfClusterPod(this.#stepper.world, observed, pod) === null,
      );
      if (forgotten.length === 0) return everything;
      for (const pod of forgotten) await this.#driver.annotate(pod, MARK.finish, 'true');
    }
  }

  async #compare(state: State, isComparable = (_: string) => true): Promise<ReplayResult['difference']> {
    const observed = observe(await this.#atRest(), this.#namespaces);
    const real = snapshotOfCluster(this.#stepper.world, observed).filter(isComparable);
    const model = snapshotOfModel(this.#stepper, state).filter(isComparable);
    return sameSnapshot(real, model)
      ? null
      : { onlyInCluster: without(real, model), onlyInModel: without(model, real) };
  }

  /** For a trap: everything that waited for the replay may go on now, and the cluster must still be stuck. */
  async #ending(): Promise<{ ending: string; reproduced: boolean }> {
    const { property, trace } = this.#way;
    const { world, codec } = this.#stepper;
    const last = trace.steps.at(-1)?.after ?? trace.start;
    if (property.kind === 'outage') {
      const service = world.services[property.service]!;
      const ready = await this.#countReady(service, last);
      const what = service.spec.standsFor ? 'ready pod' : 'ready endpoint';
      return {
        ending: `${service.spec.standsFor ?? 'Service'}/${service.spec.name} has ${count(ready, what)} on machines that run`,
        reproduced: ready < service.minReady && ready === readyEndpoints(this.#stepper, last, service),
      };
    }
    await new Release(this.#cluster, this.#driver, this.#stepper, this.#namespaces).run(last);
    if (property.kind === 'stuck-drain') {
      // A drain of a machine that never comes back waits for the machine and says nothing about the manifests.
      const left = [...this.#driver.drains.keys()].filter((name) => {
        const node = world.nodes.findIndex((one) => one.name === name);
        return world.options.nodesReturn || !(last.head[codec.layout.node + node]! & NodeFlag.Down);
      });
      return {
        ending:
          left.length > 0
            ? `the drain of ${left.join(', ')} still waits after every pod had its chance`
            : 'the drain completed',
        reproduced: left.length > 0,
      };
    }
    const { spec } = world.workloads[property.workload]!;
    const problem = await this.#unhappyWorkload(property.workload);
    return {
      ending: problem
        ? `${spec.kind}/${spec.name}: ${problem}, after every pod had its chance`
        : `${spec.kind}/${spec.name} recovered`,
      reproduced: problem !== null,
    };
  }

  /** An outage at the end proves something only when the same count was right at the start. */
  async #compareReady(state: State): Promise<ReplayResult['difference']> {
    const { property } = this.#way;
    if (property.kind !== 'outage') return null;
    const service = this.#stepper.world.services[property.service]!;
    const real = await this.#countReady(service, state);
    const model = readyEndpoints(this.#stepper, state, service);
    if (real === model) return null;
    const line = (ready: number) => `${service.spec.name}: ${count(ready, 'ready endpoint')}`;
    return { onlyInCluster: [line(real)], onlyInModel: [line(model)] };
  }

  /** Endpoints on machines that run; without a Service there are none, so the ready pods count instead. */
  async #countReady({ spec }: ModelService, state: State): Promise<number> {
    const { world, codec } = this.#stepper;
    const running = new Set(
      world.nodes
        .filter((_, node) => !(state.head[codec.layout.node + node]! & NodeFlag.Down))
        .map(({ name }) => name),
    );
    const everything = await this.#driver.untilQuiet();
    if (spec.standsFor) {
      const workload = world.workloads.find(
        ({ spec: { kind, name, namespace } }) =>
          kind === spec.standsFor && name === spec.name && namespace === spec.namespace,
      )!;
      return this.#podsOf(workload, observe(everything, this.#namespaces)).filter(
        (pod) =>
          isPodReady(pod) && !pod.metadata.deletionTimestamp && running.has(String(pod.spec?.nodeName)),
      ).length;
    }
    return endpointsOf(everything.endpointSlices, spec).filter(
      ({ conditions, nodeName }) => conditions.ready && running.has(nodeName),
    ).length;
  }

  #podsOf({ spec }: ModelWorkload, observed: Observed): KubeObject[] {
    return observed.pods.filter((pod) => {
      const line = lineOfClusterPod(this.#stepper.world, observed, pod) ?? '';
      const prefix = `pod ${realKind(spec)}/${spec.title}`;
      return line.startsWith(prefix) && /^(-\d+)? version /.test(line.slice(prefix.length));
    });
  }

  async #unhappyWorkload(index: number): Promise<string | null> {
    const { world } = this.#stepper;
    const workload = world.workloads[index]!;
    const everything = await this.#driver.untilQuiet();
    const observed = observe(everything, new Set([workload.spec.namespace]));
    const own = this.#podsOf(workload, observed);
    const ready = own.filter((pod) => isPodReady(pod) && !pod.metadata.deletionTimestamp).length;
    const last = this.#way.trace.steps.at(-1)?.after ?? this.#way.trace.start;
    const wanted = allowedSize(workload, new Narrator(this.#stepper).wantedReplicas(last, workload));
    if (ready !== wanted || own.length !== wanted)
      return `${ready} of ${wanted} pods are ready and ${own.length} exist`;
    const { spec } = workload;
    const object = [...everything.deployments, ...everything.statefulSets, ...everything.daemonSets].find(
      ({ metadata }) => metadata.namespace === spec.namespace && metadata.name === spec.name,
    );
    const template = object?.spec?.template as KubeObject | undefined;
    const newest = template?.metadata.annotations?.[MARK.revision];
    const old = own.filter(({ metadata }) => metadata.annotations?.[MARK.revision] !== newest).length;
    return template && old > 0 ? `${old} of ${own.length} pods still run an old version` : null;
  }
}

/**
 * `rollingUpdate` goes through a map of Go, whose order is random:
 * https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/controller/daemon/update.go
 */
function isOtherDaemonPod(
  { onlyInCluster, onlyInModel }: { onlyInCluster: string[]; onlyInModel: string[] },
  steps: TraceStep[],
): boolean {
  const isRollout = steps.some(({ step, victims }) => step === Step.SyncDaemonSet && victims.length > 0);
  const anyNode = (lines: string[]) => lines.map((line) => line.replace(/ on \S+ /, ' ')).sort();
  return (
    isRollout &&
    onlyInCluster.every((line) => line.startsWith('pod DaemonSet/')) &&
    sameSnapshot(anyNode(onlyInCluster), anyNode(onlyInModel))
  );
}

function without(lines: string[], others: string[]): string[] {
  const rest = [...others];
  return lines.filter((line) => {
    const index = rest.indexOf(line);
    if (index >= 0) rest.splice(index, 1);
    return index < 0;
  });
}

/** Whether in one of the states several owners of pods want the last room of a quota at the same time. */
export function hasQuotaRace(stepper: Stepper, states: State[]): boolean {
  return states.some((state) => {
    const waiting = stepper.world.workloads.filter(
      (workload) => workload.quotas.length > 0 && stepper.missingPods(state, workload) > 0,
    );
    const owners = waiting.reduce((sum, workload) => sum + stepper.missingOf(state, workload).length, 0);
    return (
      owners > 1 &&
      waiting.some((workload) => {
        const room = stepper.quotaRoom(state, workload);
        return room > 0 && stepper.isQuotaContested(state, room);
      })
    );
  });
}
