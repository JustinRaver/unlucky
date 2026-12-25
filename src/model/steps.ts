import type { EventKind } from './options.ts';

/** Every kind of transition of the model. */
export const Step = {
  Rollout: 0,
  BadRollout: 1,
  Drain: 2,
  NodeFailure: 3,
  ZoneFailure: 4,
  Crash: 5,
  ScaleDown: 6,
  ScaleUp: 7,

  /** Somebody puts the last good version back; this repairs and is no event of the budget. */
  Revert: 8,

  SyncDeployment: 9,
  DeletePods: 10,
  CreatePods: 11,
  SyncStatefulSet: 12,
  SyncDaemonSet: 13,
  Schedule: 14,
  Preempt: 15,
  SyncBudget: 16,

  PodStarted: 17,
  PodReady: 18,
  PodAvailable: 19,
  PodGone: 20,
  Evict: 21,
  DrainDone: 22,
  NodeDetected: 23,
  TaintEviction: 24,
  NodeBack: 25,
  AutoscalerRestores: 26,

  /** The new manifests replace the old ones: always the first step of a search that begins with a change. */
  Apply: 27,
} as const;
export type Step = (typeof Step)[keyof typeof Step];

const EVENT_OF_STEP: Partial<Record<Step, EventKind>> = {
  [Step.Rollout]: 'rollout',
  [Step.BadRollout]: 'bad-rollout',
  [Step.Drain]: 'drain',
  [Step.NodeFailure]: 'node-failure',
  [Step.ZoneFailure]: 'zone-failure',
  [Step.Crash]: 'crash',
  [Step.ScaleDown]: 'scale-down',
  [Step.ScaleUp]: 'scale-up',
};

export function eventOf(step: Step): EventKind | null {
  return EVENT_OF_STEP[step] ?? null;
}

export const isEvent = (step: Step): boolean => step <= Step.ScaleUp;

/** Steps that a human or a new event has to start; nothing recovers through them by itself. */
export const isExternal = (step: Step): boolean => step <= Step.Revert;

export const isController = (step: Step): boolean => step >= Step.SyncDeployment && step <= Step.SyncBudget;

export const STEP_NAMES = Object.fromEntries(
  Object.entries(Step).map(([name, value]) => [
    value,
    name.replace(/\B[A-Z]/g, (c) => `-${c}`).toLowerCase(),
  ]),
) as Record<Step, string>;
