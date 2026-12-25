import type { State } from '../model/state.ts';
import type { Stepper } from '../model/stepper.ts';
import type { Change } from '../model/change.ts';
import { Step } from '../model/steps.ts';
import type { SearchResult } from './search.ts';

export interface TraceStep {
  step: Step;
  subject: number;
  detail: number;
  /** Pods that the step deleted, as they were before it. */
  victims: number[];
  /** The concrete state after the step: nodes and revisions keep their names along the trace. */
  after: State;
}

export interface Trace {
  start: State;
  steps: TraceStep[];
}

/**
 * The search stores one representative per symmetry class. This walks the path again with concrete nodes and
 * picks, at each step, a successor whose representative is the next state of the path.
 */
export function rebuildTrace(stepper: Stepper, result: SearchResult, target: number): Trace {
  const path: number[] = [];
  for (let id = target; id >= 0; id = result.parents[id]!) path.push(id);
  path.reverse();

  const start = stepper.newState();
  result.store.load(path[0]!, start);
  const steps: TraceStep[] = [];
  const wanted = stepper.newState();
  const candidate = stepper.newState();
  stepper.filter = { ...result.filter, events: true };
  let state = start;
  for (const id of path.slice(1)) {
    result.store.load(id, wanted);
    stepper.current.copyFrom(state);
    let found: TraceStep | null = null;
    stepper.expand((step, subject, detail) => {
      if (found) return;
      candidate.copyFrom(stepper.next);
      stepper.codec.canonicalize(candidate);
      if (!sameState(candidate, wanted)) return;
      const after = stepper.newState();
      after.copyFrom(stepper.next);
      after.sortPods();
      found = { step, subject, detail, victims: [...stepper.victims], after };
    });
    if (!found) throw new Error('the trace does not follow from the model; please report this bug');
    steps.push(found);
    state = (found as TraceStep).after;
  }
  return { start, steps };
}

/** Puts the change that a search begins with in front of the trace. */
export function withChange({ start, steps }: Trace, changes: Change[]): Trace {
  const change = changes.find(({ after }) => sameState(after, start));
  if (!change) throw new Error('the trace does not begin with the change; please report this bug');
  const { before, after, victims } = change;
  return { start: before, steps: [{ step: Step.Apply, subject: 0, detail: 0, victims, after }, ...steps] };
}

/** The state in which the search began. */
export function rootOf({ start, steps }: Trace): State {
  return steps[0]?.step === Step.Apply ? steps[0].after : start;
}

export function sameState(a: State, b: State): boolean {
  if (a.count !== b.count) return false;
  for (let i = 0; i < a.head.length; i++) if (a.head[i] !== b.head[i]) return false;
  for (let i = 0; i < a.count; i++) if (a.pods[i] !== b.pods[i]) return false;
  return true;
}
