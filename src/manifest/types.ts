import type { IntOrPercent } from './quantity.ts';
import type { Labels, Requirement, Selector } from './selector.ts';

export type Resources = Readonly<Record<string, number>>;

export interface Toleration {
  key: string;
  operator: string;
  value: string;
  effect: string;
  seconds: number | null;
}

export interface Taint {
  key: string;
  value: string;
  effect: string;
}

export interface PodAffinityTerm {
  selector: Selector;
  topologyKey: string;
  /** `null`: the pod's own namespace. */
  namespaces: string[] | null;
  namespaceSelector: Selector;
  matchLabelKeys: string[];
  mismatchLabelKeys: string[];
  weight: number;
}

export interface SpreadConstraint {
  maxSkew: number;
  topologyKey: string;
  hard: boolean;
  selector: Selector;
  minDomains: number;
  honorAffinity: boolean;
  honorTaints: boolean;
  matchLabelKeys: string[];
}

export interface ContainerResources {
  name: string;
  /** A sidecar is an init container that keeps running. */
  role: 'main' | 'sidecar' | 'init';
  requests: Resources;
  limits: Resources;
}

export interface PodTemplate {
  labels: Labels;
  containers: ContainerResources[];
  overhead: Resources;
  /** Why the API server refuses such a pod because of a LimitRange. */
  rejection: string | null;
  requests: Resources;
  /** What the scoring plugins assume for a pod without requests. */
  scoringRequests: Resources;
  nodeName: string | null;
  nodeSelector: Labels;
  /** `null` when there is no required node affinity; one of the terms must match. */
  nodeAffinity: Requirement[][] | null;
  preferredNodes: { weight: number; requirements: Requirement[] }[];
  tolerations: Toleration[];
  affinity: PodAffinityTerm[];
  antiAffinity: PodAffinityTerm[];
  preferredAffinity: PodAffinityTerm[];
  preferredAntiAffinity: PodAffinityTerm[];
  spread: SpreadConstraint[];
  priorityClassName: string | null;
  priority: number | null;
  preemptionPolicy: 'PreemptLowerPriority' | 'Never' | null;
}

export type WorkloadKind = 'Deployment' | 'StatefulSet' | 'DaemonSet' | 'ReplicaSet' | 'Pod';

export interface Workload {
  kind: WorkloadKind;
  namespace: string;
  name: string;
  /** See {@link Named}. */
  title: string;
  source: string;
  line: number;
  replicas: number;
  /** False when the manifest leaves `spec.replicas` out, so that `kubectl apply` does not touch it. */
  replicasInManifest: boolean;
  template: PodTemplate;
  /** The template of the pods that already run, while a changed manifest is applied; see `applyOver`. */
  oldTemplate?: PodTemplate;
  /**
   * What it was before a change took it away. Then `kind` is Pod, because only its pods are left, and they are
   * in deletion.
   */
  deletedKind?: WorkloadKind;
  /** Parts of the manifest as text with sorted keys: any difference makes a new version, also one of an image. */
  written: { template: string; fixed: Readonly<Record<string, string>> };
  /** Set by the comparison with a real cluster, which also scales past the limits of an autoscaler. */
  scaledTo?: number;
  /** `matchLabels` of the selector; empty for a Pod. */
  selectorLabels: Labels;
  minReadySeconds: number;
  strategy: 'RollingUpdate' | 'Recreate' | 'OnDelete' | 'None';
  maxSurge: IntOrPercent;
  maxUnavailable: IntOrPercent;
  paused: boolean;
  parallel: boolean;
  partition: number;
}

interface Named {
  namespace: string;
  name: string;
  /** The name for reports: with the namespace when another namespace has the same name. */
  title: string;
  source: string;
  line: number;
}

export interface Service extends Named {
  selector: Labels;
  /** The kind of a workload that no Service selects; the search checks it as if it had one with its name. */
  standsFor: WorkloadKind | null;
}

export interface DisruptionBudget extends Named {
  selector: Selector;
  minAvailable: IntOrPercent | null;
  maxUnavailable: IntOrPercent | null;
  alwaysAllowUnhealthy: boolean;
}

export interface Autoscaler extends Named {
  targetKind: string;
  targetName: string;
  minReplicas: number;
  maxReplicas: number;
  /** False when `behavior` has the select policy `Disabled` for this direction. */
  mayScaleDown: boolean;
  mayScaleUp: boolean;
}

export interface Quota extends Named {
  /** Limits on `pods` and on requests, keyed like {@link Resources}. */
  hard: Resources;
}

export interface PriorityClass {
  name: string;
  value: number;
  globalDefault: boolean;
  preemptionPolicy: 'PreemptLowerPriority' | 'Never';
}

export interface NodeSpec {
  name: string;
  labels: Labels;
  taints: Taint[];
  /** `null`: enough room for everything. */
  allocatable: Resources | null;
  unschedulable: boolean;
  /** True for a node that stands for a cluster that nobody described, so its labels prove nothing. */
  invented: boolean;
}

export interface FieldNote {
  object: string;
  namespace: string;
  path: string;
  reason: string;
  source: string;
}

export interface Manifests {
  /** What runs already when these manifests are applied; without it they start on an empty cluster. */
  before?: Manifests;
  workloads: Workload[];
  services: Service[];
  budgets: DisruptionBudget[];
  autoscalers: Autoscaler[];
  quotas: Quota[];
  priorityClasses: PriorityClass[];
  namespaces: Map<string, Labels>;
  nodes: NodeSpec[];
  /** Fields that the model does not know, so that a verdict never hides them. */
  notes: FieldNote[];
  /** Kinds without a part in the model, with the number of objects. */
  skippedKinds: Map<string, number>;
  /** Files of a folder without any Kubernetes object. */
  skippedFiles: string[];
}
