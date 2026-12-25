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
    'phase: Running',
    'startTime: {{ Now | Quote }}',
  ].join('\n');
}

const NODE_STATUS = `conditions:
{{ range NodeConditions }}
- {type: {{ .type | Quote }}, status: {{ .status | Quote }}, reason: {{ .reason | Quote }}, message: {{ .message | Quote }}, lastHeartbeatTime: {{ Now | Quote }}, lastTransitionTime: {{ Now | Quote }}}
{{ end }}
phase: Running`;

function stage(name: string, kind: 'Pod' | 'Node', conditions: object[], next: object): object {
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
export function kubeletStages(gated: boolean): object[] {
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
  ];
}

/** The waits of the real defaults, 40 seconds and 5 minutes, only make a replay slow. */
export const UNREACHABLE_SECONDS = 2;
/** After this time without a sign of life the node controller marks a node; kwok sends one four times as often. */
const SILENCE_SECONDS = 12;

export function clusterConfig(gated: boolean): string {
  const patch = (name: string, extra: Record<string, string>) => ({
    name,
    extraArgs: Object.entries(extra).map(([key, value]) => ({ key, value })),
  });
  const kwokctl = {
    apiVersion: 'config.kwok.x-k8s.io/v1alpha1',
    kind: 'KwokctlConfiguration',
    componentsPatches: [
      patch('kwok-controller', {
        'node-lease-duration-seconds': String(SILENCE_SECONDS),
      }),
      patch('kube-controller-manager', {
        'node-monitor-period': '1s',
        'node-monitor-grace-period': `${SILENCE_SECONDS}s`,
        'horizontal-pod-autoscaler-sync-period': '1s',
      }),
      patch('kube-apiserver', {
        'default-unreachable-toleration-seconds': String(UNREACHABLE_SECONDS),
        'default-not-ready-toleration-seconds': String(UNREACHABLE_SECONDS),
      }),
    ],
  };
  return [kwokctl, ...kubeletStages(gated)].map((entry) => JSON.stringify(entry)).join('\n---\n');
}
