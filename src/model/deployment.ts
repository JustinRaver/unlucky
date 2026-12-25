import { scaledValue, type IntOrPercent } from '../manifest/quantity.ts';

/**
 * One pass of the Deployment controller, on plain numbers. Index 0 is the oldest ReplicaSet.
 * https://github.com/kubernetes/kubernetes/tree/v1.36.1/pkg/controller/deployment
 */
export interface DeploymentView {
  replicas: number;
  /** Index of the ReplicaSet that has the wanted pod template. */
  target: number;
  /** `spec.replicas` of each ReplicaSet; the controller writes its result here. */
  spec: number[];
  /** Annotation `deployment.kubernetes.io/desired-replicas` of each ReplicaSet, written as well. */
  desired: number[];
  available: number[];
}

export interface RollingLimits {
  maxSurge: IntOrPercent;
  maxUnavailable: IntOrPercent;
}

/**
 * The surge is rounded up and the unavailability down; when both end at zero, one pod may be unavailable.
 * https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/controller/deployment/util/deployment_util.go ResolveFenceposts
 */
export function resolveFenceposts(
  limits: RollingLimits,
  replicas: number,
): [surge: number, unavailable: number] {
  const surge = scaledValue(limits.maxSurge, replicas, 'up');
  const unavailable = scaledValue(limits.maxUnavailable, replicas, 'down');
  return surge === 0 && unavailable === 0 ? [0, 1] : [surge, Math.min(unavailable, replicas)];
}

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

/** deployment_controller.go syncDeployment. Returns whether the controller wrote anything. */
export function syncDeployment(
  view: DeploymentView,
  strategy: 'RollingUpdate' | 'Recreate',
  limits: RollingLimits,
  paused: boolean,
  oldPodsExist: boolean,
): boolean {
  const before = [...view.spec, ...view.desired];
  const scaling = view.spec.some((size, rs) => size > 0 && view.desired[rs] !== view.replicas);
  if (paused || scaling) scaleProportionally(view, strategy, limits);
  else if (strategy === 'Recreate') rolloutRecreate(view, oldPodsExist);
  else rolloutRolling(view, limits);
  return [...view.spec, ...view.desired].some((value, index) => value !== before[index]);
}

/** sync.go scaleReplicaSet without `forceUpdate` */
function scaleReplicaSet(view: DeploymentView, rs: number, size: number): boolean {
  if (view.spec[rs] === size) return false;
  view.spec[rs] = size;
  view.desired[rs] = view.replicas;
  return true;
}

/** rolling.go rolloutRolling */
function rolloutRolling(view: DeploymentView, limits: RollingLimits): void {
  const { spec, target, replicas } = view;
  const [, maxUnavailable] = resolveFenceposts(limits, replicas);

  const current = spec[target]!;
  if (current > replicas) {
    scaleReplicaSet(view, target, replicas);
    return;
  }
  const room = replicas + scaledValue(limits.maxSurge, replicas, 'up') - sum(spec);
  if (current < replicas && room > 0) {
    scaleReplicaSet(view, target, current + Math.min(room, replicas - current));
    return;
  }

  const old = spec.map((_, rs) => rs).filter((rs) => rs !== target && spec[rs]! > 0);
  if (old.length === 0) return;
  const minAvailable = replicas - (replicas === 0 ? 0 : maxUnavailable);
  const newUnavailable = spec[target]! - view.available[target]!;
  const maxScaledDown = sum(spec) - minAvailable - newUnavailable;
  if (maxScaledDown <= 0) return;

  // rolling.go cleanupUnhealthyReplicas
  let cleaned = 0;
  for (const rs of old) {
    if (cleaned >= maxScaledDown) break;
    const unhealthy = spec[rs]! - view.available[rs]!;
    if (unhealthy === 0) continue;
    const count = Math.min(maxScaledDown - cleaned, unhealthy);
    if (count < 0) return;
    scaleReplicaSet(view, rs, spec[rs]! - count);
    cleaned += count;
  }

  // rolling.go scaleDownOldReplicaSetsForRollingUpdate
  let excess = sum([target, ...old].map((rs) => view.available[rs]!)) - minAvailable;
  for (const rs of old) {
    if (excess <= 0) break;
    const count = Math.min(spec[rs]!, excess);
    scaleReplicaSet(view, rs, spec[rs]! - count);
    excess -= count;
  }
}

/** recreate.go rolloutRecreate */
function rolloutRecreate(view: DeploymentView, oldPodsExist: boolean): void {
  let scaledDown = false;
  view.spec.forEach((_, rs) => {
    if (rs !== view.target) scaledDown = scaleReplicaSet(view, rs, 0) || scaledDown;
  });
  if (!scaledDown && !oldPodsExist) scaleReplicaSet(view, view.target, view.replicas);
}

/** sync.go scale */
function scaleProportionally(
  view: DeploymentView,
  strategy: 'RollingUpdate' | 'Recreate',
  limits: RollingLimits,
): void {
  const { spec, target, replicas } = view;
  const active = spec.map((_, rs) => rs).filter((rs) => spec[rs]! > 0);
  if (active.length <= 1) {
    scaleReplicaSet(view, active[0] ?? target, replicas);
    return;
  }
  const saturated =
    spec[target] === replicas && view.desired[target] === replicas && view.available[target] === replicas;
  if (saturated) {
    for (const rs of active) if (rs !== target) scaleReplicaSet(view, rs, 0);
    return;
  }
  if (strategy !== 'RollingUpdate') return;

  const allowed = replicas > 0 ? replicas + resolveFenceposts(limits, replicas)[0] : 0;
  const toAdd = allowed - sum(spec);
  // Larger ReplicaSets first; among equals the newer one first when growing, the older one when shrinking.
  active.sort((a, b) => spec[b]! - spec[a]! || (toAdd > 0 ? b - a : a - b));
  let added = 0;
  const sizes = active.map((rs) => {
    const share = proportion(view, limits, rs, toAdd, added);
    added += share;
    return spec[rs]! + share;
  });
  sizes[0] = Math.max(0, sizes[0]! + toAdd - added);
  active.forEach((rs, index) => {
    spec[rs] = sizes[index]!;
    view.desired[rs] = replicas;
  });
}

/** deployment_util.go GetReplicaSetProportion */
function proportion(
  view: DeploymentView,
  limits: RollingLimits,
  rs: number,
  toAdd: number,
  added: number,
): number {
  if (toAdd === 0 || toAdd === added) return 0;
  const size = view.spec[rs]!;
  let fraction = -size;
  if (view.replicas > 0) {
    const maxNow = view.replicas + resolveFenceposts(limits, view.replicas)[0];
    const desiredBefore = view.desired[rs]!;
    // The annotation max-replicas holds the same sum as it was when the ReplicaSet was last scaled.
    const maxBefore = desiredBefore + resolveFenceposts(limits, desiredBefore)[0];
    fraction = Math.round((size * maxNow) / maxBefore) - size;
  }
  return toAdd > 0 ? Math.min(fraction, toAdd - added) : Math.max(fraction, toAdd - added);
}
