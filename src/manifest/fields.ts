import type { Json } from './access.ts';

/** `true`: the model uses it or it cannot change availability. A text: the reason why the model differs. */
type FieldRule = true | string | FieldTree | Unless;
interface FieldTree {
  /** `*` is the rule for all fields that the tree does not name. */
  [field: string]: FieldRule;
}

/** The model does the same as Kubernetes as long as the field has its usual value. */
class Unless {
  readonly usual: string;
  readonly reason: string;
  constructor(usual: string, reason: string) {
    this.usual = usual;
    this.reason = reason;
  }
}

const labelSelector: FieldTree = { matchLabels: true, matchExpressions: true };

const metadata: FieldTree = {
  name: true,
  generateName: true,
  namespace: true,
  labels: true,
  annotations: true,
  uid: true,
  resourceVersion: true,
  generation: true,
  creationTimestamp: true,
  managedFields: true,
  ownerReferences: true,
  selfLink: true,
  finalizers: 'finalizers can keep an object after its deletion; the model removes it at once',
};

const podAffinityTerm: FieldTree = {
  labelSelector,
  topologyKey: true,
  namespaces: true,
  namespaceSelector: labelSelector,
  matchLabelKeys: true,
  mismatchLabelKeys: true,
};

const nodeSelectorTerm: FieldTree = { matchExpressions: true, matchFields: true };

const podAffinity: FieldTree = {
  requiredDuringSchedulingIgnoredDuringExecution: podAffinityTerm,
  preferredDuringSchedulingIgnoredDuringExecution: { weight: true, podAffinityTerm },
};

const HOST_PORT = 'two pods with the same host port cannot share a node; the model does not know host ports';

const container: FieldTree = {
  name: true,
  image: true,
  imagePullPolicy: true,
  command: true,
  args: true,
  workingDir: true,
  env: true,
  envFrom: true,
  ports: { name: true, containerPort: true, protocol: true, hostIP: true, hostPort: HOST_PORT },
  resources: {
    requests: true,
    limits: true,
    claims: 'dynamic resource allocation is not modelled; the scheduler of the model ignores the claim',
  },
  volumeMounts: true,
  volumeDevices: true,
  livenessProbe: true,
  readinessProbe: true,
  startupProbe: true,
  lifecycle: true,
  securityContext: true,
  stdin: true,
  stdinOnce: true,
  tty: true,
  terminationMessagePath: true,
  terminationMessagePolicy: true,
  restartPolicy: true,
  resizePolicy: true,
};

const VOLUME_CLAIM = 'the model assumes storage that every node can reach; a zonal volume pins its pod';

const podSpec: FieldTree = {
  containers: container,
  initContainers: container,
  ephemeralContainers: true,
  nodeName: true,
  nodeSelector: true,
  affinity: {
    nodeAffinity: {
      requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: nodeSelectorTerm },
      preferredDuringSchedulingIgnoredDuringExecution: { weight: true, preference: nodeSelectorTerm },
    },
    podAffinity,
    podAntiAffinity: podAffinity,
  },
  tolerations: true,
  topologySpreadConstraints: {
    maxSkew: true,
    topologyKey: true,
    whenUnsatisfiable: true,
    labelSelector,
    minDomains: true,
    nodeAffinityPolicy: true,
    nodeTaintsPolicy: true,
    matchLabelKeys: true,
  },
  priorityClassName: true,
  priority: true,
  preemptionPolicy: true,
  overhead: true,
  terminationGracePeriodSeconds: true,
  restartPolicy: true,
  serviceAccountName: true,
  serviceAccount: true,
  automountServiceAccountToken: true,
  securityContext: true,
  imagePullSecrets: true,
  hostname: true,
  subdomain: true,
  setHostnameAsFQDN: true,
  hostAliases: true,
  dnsPolicy: true,
  dnsConfig: true,
  enableServiceLinks: true,
  shareProcessNamespace: true,
  hostPID: true,
  hostIPC: true,
  hostUsers: true,
  os: true,
  volumes: { persistentVolumeClaim: VOLUME_CLAIM, ephemeral: VOLUME_CLAIM, '*': true },
  hostNetwork: HOST_PORT,
  runtimeClassName: 'the overhead and node selector of a RuntimeClass are not modelled',
  schedulerName: new Unless('default-scheduler', 'the model assumes the default scheduler'),
  schedulingGates: 'the model assumes that somebody removes the gates at once',
  readinessGates: 'the model treats a readiness gate as a part of the readiness probe',
  activeDeadlineSeconds: 'the model does not end pods after a deadline',
  resourceClaims: 'dynamic resource allocation is not modelled; the scheduler of the model ignores the claim',
  resources: 'requests at pod level are not modelled; the model adds up the requests of the containers',
};

const PER_NODE = 'the model counts ready pods in the whole cluster, not per node';

const podTemplate: FieldTree = { metadata, spec: podSpec };

const workloadStatus = true;

export const KNOWN_FIELDS: Record<string, FieldTree> = {
  Deployment: {
    spec: {
      replicas: true,
      selector: labelSelector,
      template: podTemplate,
      strategy: { type: true, rollingUpdate: { maxSurge: true, maxUnavailable: true } },
      minReadySeconds: true,
      revisionHistoryLimit: true,
      progressDeadlineSeconds: true,
      paused: true,
      podReplacementPolicy: 'an alpha field that the API server drops by default',
    },
    status: workloadStatus,
  },
  ReplicaSet: {
    spec: { replicas: true, selector: labelSelector, template: podTemplate, minReadySeconds: true },
    status: workloadStatus,
  },
  StatefulSet: {
    spec: {
      replicas: true,
      selector: labelSelector,
      template: podTemplate,
      serviceName: true,
      podManagementPolicy: true,
      updateStrategy: {
        type: true,
        rollingUpdate: {
          partition: true,
          maxUnavailable:
            'behind the feature gate MaxUnavailableStatefulSet, which is off by default in 1.36',
        },
      },
      minReadySeconds: true,
      revisionHistoryLimit: true,
      ordinals: true,
      volumeClaimTemplates: VOLUME_CLAIM,
      persistentVolumeClaimRetentionPolicy: true,
    },
    status: workloadStatus,
  },
  DaemonSet: {
    spec: {
      selector: labelSelector,
      template: podTemplate,
      updateStrategy: {
        type: true,
        rollingUpdate: {
          maxUnavailable: true,
          maxSurge: 'the model has no surge for a DaemonSet, so it leaves out the rollouts of this one',
        },
      },
      minReadySeconds: true,
      revisionHistoryLimit: true,
    },
    status: workloadStatus,
  },
  Pod: { spec: podSpec, status: true },
  Service: {
    spec: {
      selector: true,
      ports: true,
      type: true,
      clusterIP: true,
      clusterIPs: true,
      ipFamilies: true,
      ipFamilyPolicy: true,
      sessionAffinity: true,
      sessionAffinityConfig: true,
      externalTrafficPolicy: new Unless('Cluster', PER_NODE),
      internalTrafficPolicy: new Unless('Cluster', PER_NODE),
      trafficDistribution: true,
      publishNotReadyAddresses: 'the model counts only pods that are ready',
      loadBalancerIP: true,
      loadBalancerClass: true,
      loadBalancerSourceRanges: true,
      allocateLoadBalancerNodePorts: true,
      healthCheckNodePort: true,
      externalIPs: true,
      externalName: true,
    },
    status: true,
  },
  PodDisruptionBudget: {
    spec: {
      selector: labelSelector,
      minAvailable: true,
      maxUnavailable: true,
      unhealthyPodEvictionPolicy: true,
    },
    status: true,
  },
  HorizontalPodAutoscaler: {
    spec: { scaleTargetRef: true, minReplicas: true, maxReplicas: true, metrics: true, behavior: true },
    status: true,
  },
  ResourceQuota: {
    spec: {
      hard: true,
      scopes: 'the model applies the quota to every pod of the namespace',
      scopeSelector: 'the model applies the quota to every pod of the namespace',
    },
    status: true,
  },
  LimitRange: {
    spec: {
      limits: {
        type: true,
        default: true,
        defaultRequest: true,
        min: true,
        max: true,
        maxLimitRequestRatio: true,
      },
    },
  },
  PriorityClass: { value: true, globalDefault: true, description: true, preemptionPolicy: true },
  Namespace: { spec: true, status: true },
  Node: {
    spec: { taints: true, unschedulable: true, podCIDR: true, podCIDRs: true, providerID: true },
    status: true,
  },
};

const ROOT: FieldTree = { apiVersion: true, kind: true, metadata };

/** Kinds that change the behaviour of pods in ways that the model leaves out. */
export const KINDS_NOT_MODELLED: Record<string, string> = {
  Job: 'the model has no Jobs; their pods take room on the nodes that the model does not count',
  CronJob: 'the model has no Jobs; their pods take room on the nodes that the model does not count',
  ReplicationController: 'the model has no ReplicationControllers',
  VerticalPodAutoscaler: 'the model does not change requests',
  ScaledObject: 'the model knows only the HorizontalPodAutoscaler',
  Rollout: 'the model has no Argo Rollouts',
};

export function findUnknownFields(kind: string, object: Json): { path: string; reason: string }[] {
  const found: { path: string; reason: string }[] = [];
  walk(object, { ...ROOT, ...KNOWN_FIELDS[kind] }, '', found);
  return found;
}

function walk(value: Json, rule: FieldRule, path: string, found: { path: string; reason: string }[]): void {
  // Zero and false say in words what the default says anyway.
  if (rule === true || value === null || value === 0 || value === false) return;
  if (rule instanceof Unless && value === rule.usual) return;
  if (typeof rule === 'string' || rule instanceof Unless) {
    const reason = typeof rule === 'string' ? rule : rule.reason;
    if (!found.some((entry) => entry.path === path)) found.push({ path, reason });
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) walk(entry, rule, `${path}[]`, found);
    return;
  }
  if (typeof value !== 'object') return;
  for (const [field, child] of Object.entries(value)) {
    const childPath = path === '' ? field : `${path}.${field}`;
    walk(child, rule[field] ?? rule['*'] ?? 'the model does not know this field', childPath, found);
  }
}
