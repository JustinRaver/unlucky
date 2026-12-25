import type { KubeObject } from './api.ts';

/** Marks that the harness puts on real objects; kwok reads them in the stages below. */
export const MARK = {
  /** On a pod template: number of the version, starting with 0. */
  revision: 'unlucky.dev/revision',
  /** On a pod template: the version never becomes ready. */
  broken: 'unlucky.dev/broken',
  /** On a pod: its machine does not run, so nothing happens to it. */
  frozen: 'unlucky.dev/frozen',
  /** On a pod, in a cluster with gates: the kubelet may start it. */
  start: 'unlucky.dev/may-start',
  /** On a pod, in a cluster with gates: the kubelet may finish its deletion. */
  finish: 'unlucky.dev/may-finish',
} as const;

/** Longer than any replay, for waits that only the replay may end. */
export const HOLD_SECONDS = 3600;

/** Holds a new pod back from the scheduler, in a cluster with gates. */
export const GATE = 'unlucky.dev/hold';

const annotation = (name: string, operator: 'Exists' | 'DoesNotExist') => ({
  jq: { key: `.metadata.annotations["${name}"]`, operator },
});
const deleted = (operator: 'Exists' | 'DoesNotExist') => ({
  jq: { key: '.metadata.deletionTimestamp', operator },
});

/** One condition per line, in the template language of kwok. */
function podStatus(ready: 'True' | 'False'): string {
  const condition = (type: string, status: string) =>
    `- {type: ${type}, status: "${status}", lastTransitionTime: {{ Now | Quote }}}`;
  return [
    'conditions:',
    condition('Initialized', 'True'),
    condition('ContainersReady', ready),
    condition('Ready', ready),
    'containerStatuses:',
    '{{ range .spec.containers }}',
    `- {name: {{ .name | Quote }}, image: {{ .image | Quote }}, ready: ${ready === 'True'}, restartCount: 0, state: {running: {startedAt: {{ Now | Quote }}}}}`,
    '{{ end }}',
    // A pod without an address never becomes an endpoint of a Service.
    `podIP: {{ PodIPWith .spec.nodeName false ( or .metadata.uid "" ) ( or .metadata.name "" ) ( or .metadata.namespace "" ) | Quote }}`,
    'phase: Running',
    'startTime: {{ Now | Quote }}',
  ].join('\n');
}

const NODE_STATUS = `conditions:
{{ range NodeConditions }}
- {type: {{ .type | Quote }}, status: {{ .status | Quote }}, reason: {{ .reason | Quote }}, message: {{ .message | Quote }}, lastHeartbeatTime: {{ Now | Quote }}, lastTransitionTime: {{ Now | Quote }}}
{{ end }}
phase: Running`;

/** The kinds with stages, in the order in which kwok has to get them. */
export const STAGE_KINDS = ['Node', 'Pod', 'ConfigMap'] as const;

interface Stage extends KubeObject {
  spec: {
    resourceRef: { apiGroup: string; kind: (typeof STAGE_KINDS)[number] };
    selector: object;
    next: object;
  };
}

function stage(name: string, kind: (typeof STAGE_KINDS)[number], conditions: object[], next: object): Stage {
  return {
    apiVersion: 'kwok.x-k8s.io/v1alpha1',
    kind: 'Stage',
    metadata: { name },
    spec: { resourceRef: { apiGroup: 'v1', kind }, selector: { matchExpressions: conditions }, next },
  };
}

/**
 * What a kubelet does, as kwok stages. With `gated` a pod starts and stops only when the harness says so.
 * https://kwok.sigs.k8s.io/docs/user/stages-configuration/
 */
export function kubeletStages(gated: boolean): Stage[] {
  const alive = [deleted('DoesNotExist'), annotation(MARK.frozen, 'DoesNotExist')];
  const isReady = '.status.conditions.[] | select( .type == "Ready" ) | .status';
  return [
    stage('node-start', 'Node', [{ jq: { key: '.status.phase', operator: 'DoesNotExist' } }], {
      statusTemplate: NODE_STATUS,
    }),
    stage(
      'pod-ready',
      'Pod',
      [
        ...alive,
        annotation(MARK.broken, 'DoesNotExist'),
        ...(gated ? [annotation(MARK.start, 'Exists')] : []),
        { jq: { key: isReady, operator: 'NotIn', values: ['True'] } },
      ],
      { statusTemplate: podStatus('True') },
    ),
    stage(
      'pod-never-ready',
      'Pod',
      [
        ...alive,
        annotation(MARK.broken, 'Exists'),
        ...(gated ? [annotation(MARK.start, 'Exists')] : []),
        { jq: { key: '.status.phase', operator: 'In', values: ['Pending'] } },
      ],
      { statusTemplate: podStatus('False') },
    ),
    stage(
      'pod-stopped',
      'Pod',
      [
        deleted('Exists'),
        annotation(MARK.frozen, 'DoesNotExist'),
        ...(gated ? [annotation(MARK.finish, 'Exists')] : []),
      ],
      { finalizers: { empty: true }, delete: true },
    ),
    // Matches nothing. kwok reads stages in order, so when it knows this one it knows all those for pods.
    stage('all-stages-known', 'ConfigMap', [annotation(MARK.start, 'Exists')], {}),
  ];
}

/** The waits of the real defaults, 40 seconds and 5 minutes, only make a replay slow. */
export const UNREACHABLE_SECONDS = 2;
/** After this time without a sign of life the node controller marks a node; kwok sends one four times as often. */
const SILENCE_SECONDS = 12;

/** The replay steers the scheduler with a preferred node; with this weight no other score can win over it. */
export const SCHEDULER_CONFIG = JSON.stringify({
  apiVersion: 'kubescheduler.config.k8s.io/v1',
  kind: 'KubeSchedulerConfiguration',
  profiles: [
    {
      schedulerName: 'default-scheduler',
      plugins: { score: { enabled: [{ name: 'NodeAffinity', weight: 1000 }] } },
    },
  ],
});
export const SCHEDULER_CONFIG_PATH = '/etc/unlucky/scheduler.yaml';

export function clusterConfig(gated: boolean): string {
  const patch = (name: string, extra: Record<string, string>) => ({
    name,
    extraArgs: Object.entries(extra).map(([key, value]) => ({ key, value })),
  });
  const kwokctl = {
    apiVersion: 'config.kwok.x-k8s.io/v1alpha1',
    kind: 'KwokctlConfiguration',
    // The stages come later and one after the other, see `KwokCluster`.
    options: { enableCRDs: ['Stage'], ...(gated ? { kubeSchedulerConfig: SCHEDULER_CONFIG_PATH } : {}) },
    componentsPatches: [
      patch('kwok-controller', {
        'node-lease-duration-seconds': String(SILENCE_SECONDS),
      }),
      patch('kube-controller-manager', {
        'node-monitor-period': '1s',
        // By default a zone gets the taint for one dead node every 10 seconds, and all nodes without a zone share one.
        'node-eviction-rate': '1000',
        // When 3 nodes and 55 % of a zone are dead, the controller stops all evictions there, which the model leaves
        // out: node_lifecycle_controller.go ComputeZoneState. Cases that share a cluster share the nodes without a zone,
        // and in a replay it also happens when the nodes of a dead zone come back one after the other.
        'unhealthy-zone-threshold': '2',
        'node-monitor-grace-period': `${SILENCE_SECONDS}s`,
        'horizontal-pod-autoscaler-sync-period': '1s',
        // A pod that is overdue on a dead machine leaves the usage of a quota only at the next full sync.
        'resource-quota-sync-period': '3s',
      }),
      // The scheduler looks again at pods that it could not place, even when no event gives a reason to; this
      // happens after 5 minutes by default.
      patch('kube-scheduler', { 'pod-max-in-unschedulable-pods-duration': '1s' }),
      patch('kube-apiserver', {
        // With gates the replay itself says when the 5 minutes are over.
        ...(gated ? {} : { 'default-unreachable-toleration-seconds': String(UNREACHABLE_SECONDS) }),
      }),
    ],
  };
  return JSON.stringify(kwokctl);
}
