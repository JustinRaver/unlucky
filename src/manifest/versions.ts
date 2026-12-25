import { InputError } from './errors.ts';

/** https://kubernetes.io/docs/reference/using-api/deprecation-guide/ */
const REMOVED: Record<string, { version: string; removed: string; now: string }[]> = {
  ...Object.fromEntries(
    ['Deployment', 'DaemonSet', 'ReplicaSet', 'StatefulSet'].map((kind) => [
      kind,
      ['extensions/v1beta1', 'apps/v1beta1', 'apps/v1beta2'].map((version) => ({
        version,
        removed: '1.16',
        now: 'apps/v1',
      })),
    ]),
  ),
  PodDisruptionBudget: [{ version: 'policy/v1beta1', removed: '1.25', now: 'policy/v1' }],
  HorizontalPodAutoscaler: [
    { version: 'autoscaling/v2beta1', removed: '1.25', now: 'autoscaling/v2' },
    { version: 'autoscaling/v2beta2', removed: '1.26', now: 'autoscaling/v2' },
  ],
  PriorityClass: ['v1alpha1', 'v1beta1'].map((version) => ({
    version: `scheduling.k8s.io/${version}`,
    removed: '1.22',
    now: 'scheduling.k8s.io/v1',
  })),
};

/** Their defaults and their fields were different, so reading them like today's version could be wrong. */
export function rejectOldVersion(kind: string, apiVersion: string, where: string): void {
  const old = REMOVED[kind]?.find(({ version }) => version === apiVersion);
  if (!old) return;
  throw new InputError(
    `${where} has the apiVersion ${apiVersion}, which Kubernetes ${old.removed} removed; change it to ${old.now}`,
  );
}
