import { Allowance } from '../check/allowance.ts';
import { completeOptions, type PartialOptions, type SearchOptions } from '../check/options.ts';
import { listBlocked, listLatentBlockers, namesOf, Runner } from '../check/run.ts';
import type { Way } from '../check/ways.ts';
import { chooseScope, without } from '../check/scope.ts';
import type { Manifests, NodeSpec } from '../manifest/types.ts';
import type { EventKind } from '../model/options.ts';
import { restrict, splitGroups } from '../model/groups.ts';
import { compileWorld } from '../model/world.ts';
import { listCandidates, type Candidate } from './candidates.ts';
import { renderPatch } from './patch.ts';
import {
  applied,
  describeTwoSteps,
  idOf,
  keepOldTemplates,
  restarted,
  withOldSizes,
  atRest,
} from './rollout.ts';

export interface Fix {
  /** Workloads of the group that the fix is for. */
  workloads: string[];
  /** Other workloads of the report that can still break these until they are fixed, too, such as by a stuck drain. */
  needs: string[];
  /**
   * With the fix the pods of so many workloads can compete for room that a search of all of them did not end. The
   * promise is then about each group of workloads alone. Empty when everything was searched together.
   */
  sharedRoom: string[];
  /** `null` when no combination holds. */
  changes: string[] | null;
  /** Strategic merge patches in YAML; empty when all changes need steps by hand. */
  patch: string;
  /** What to do by hand, in this order, because a patch would do harm. */
  steps: string[];
  /** Workloads that get a new pod template, so that their pods are replaced; the search covers this step. */
  rollouts: string[];
  /** True when the fix holds only while the scheduler places the pods as it prefers. */
  onlyLikely: boolean;
  /** How many combinations were searched before this one, and the states of the search that proves it. */
  tried: number;
  states: number;
  /** False when the limits of the command ended the search for a fix. */
  complete: boolean;
}

const MOST_CHANGES = 3;
/** Of what is left, for one search of workloads that a change brings together; most of these are small or hopeless. */
const TOGETHER_SHARE = 1 / 8;
const NO_EVENTS: ReadonlySet<EventKind> = new Set();

/**
 * For every group of workloads that can break: the cheapest combination of changes for which the same search,
 * with the same events, finds nothing.
 */
export function findFixes(
  input: Manifests,
  nodes: NodeSpec[],
  partialOptions: PartialOptions = {},
  now: () => number = () => performance.now(),
): Fix[] {
  const options = completeOptions(partialOptions);
  const allowance = new Allowance(options.maxStates, options.maxSeconds, now);
  const finder = new FixFinder(nodes, options, allowance);
  return finder.find(chooseScope(input, nodes, options.model).manifests);
}

/** `crowded`: only the search of how workloads take each other's room did not end. */
type Verdict = 'holds' | 'only-likely' | 'broken' | 'crowded' | 'unknown';

/** What a search said, and about which manifests. */
interface Judgement {
  verdict: Verdict;
  states: number;
  manifests: Manifests;
  /** See `Fix`. */
  sharedRoom: string[];
  /** What to apply first, when the whole change in one step gets stuck. */
  first: Manifests | null;
}

interface Choice {
  fix: Fix;
  /** Workloads of the group. */
  ids: ReadonlySet<string>;
  changes: Candidate[];
  /** All workloads, with the changes and those of the fixes before. */
  changed: Manifests;
  /** `null` without a fix. */
  judgement: Judgement | null;
}

interface Others {
  /** Workloads with a fix still to come. */
  later: ReadonlySet<string>;
  /** Workloads that break and have no fix yet, so that they can hold up any drain. */
  open: ReadonlySet<string>;
}

class FixFinder {
  readonly #nodes: NodeSpec[];
  readonly #options: SearchOptions;
  readonly #allowance: Allowance;
  readonly #crowded: Manifests[] = [];
  /** Workloads that cannot start without a fix. A change of another workload can make room for them. */
  #blocked: ReadonlySet<string> = new Set();
  readonly #latent: { input: Manifests; isLatent: boolean }[] = [];
  readonly #running = new WeakMap<Manifests, Manifests>();

  constructor(nodes: NodeSpec[], options: SearchOptions, allowance: Allowance) {
    this.#nodes = nodes;
    this.#options = options;
    this.#allowance = allowance;
  }

  find(manifests: Manifests): Fix[] {
    const first = new Runner(this.#nodes, this.#options, this.#allowance).run(manifests);
    this.#blocked = new Set(first.blocked.map(({ workload }) => idOf(workload)));
    const startable = first.blocked.reduce((rest, { workload }) => without(rest, workload), manifests);
    const broken = new Set(
      first.found.flatMap(({ search, ways, blockedDrain }) =>
        !blockedDrain && ways.length > 0 ? search.workloads : [],
      ),
    );
    const isBroken = (group: Manifests) => group.workloads.some((workload) => broken.has(workload));
    const groups = [
      ...splitGroups(startable, this.#nodes, this.#options.model).filter(isBroken),
      ...first.found.flatMap(({ deadlock }) => (deadlock && !isBroken(deadlock) ? [deadlock] : [])),
    ].map(idsOf);
    return this.#fixAll(groups, manifests);
  }

  /**
   * One group after the other, each with the fixes of the ones before it, so that all fixes together hold. A change
   * can bring groups together, because more pods can compete for room. When such a group has no fix yet, the first
   * attempt leaves it open and checks at the end; the second one takes no change that needs this.
   */
  #fixAll(groups: ReadonlySet<string>[], original: Manifests): Fix[] {
    const hopeless = new Set<ReadonlySet<string>>();
    for (let mayLeaveOpen = true; ; mayLeaveOpen = false) {
      let current = original;
      const choices: Choice[] = [];
      for (const [index, ids] of groups.entries()) {
        const known = choices.find((other) => other.judgement && [...ids].some((id) => other.ids.has(id)));
        // Two circles of drains can have a workload in common, so that one fix is enough for both.
        if (known && isGood(this.#judge(this.#select(current, ids)).verdict)) {
          known.ids = new Set([...known.ids, ...ids]);
          known.fix.workloads = namesOf(this.#select(current, known.ids));
          continue;
        }
        const open = openGroups(groups, choices);
        const later = new Set(mayLeaveOpen ? groups.slice(index + 1).flatMap((other) => [...other]) : []);
        const choice = this.#fixGroup(ids, current, { later, open }, hopeless.has(ids));
        current = choice.changed;
        choices.push(choice);
      }
      const open = openGroups(groups, choices);
      const failed = choices.filter(
        (choice) =>
          !this.#holdsAtTheEnd(choice, original, current) ||
          (choice.judgement && !this.#drainsEnd(choice.ids, current, open)),
      );
      if (failed.length === 0) {
        for (const choice of choices) choice.fix.needs = this.#needsOf(choice, original, groups);
        return choices.map(({ fix }) => fix);
      }
      if (!this.#hasAllowance()) {
        return choices.map((choice) =>
          failed.includes(choice)
            ? { ...noFix(choice.fix.workloads, choice.fix.tried), complete: false }
            : choice.fix,
        );
      }
      if (!mayLeaveOpen) for (const { ids } of failed) hopeless.add(ids);
    }
  }

  /** Later fixes can have changed what the search has to look at. */
  #holdsAtTheEnd({ fix, ids, judgement }: Choice, original: Manifests, current: Manifests): boolean {
    if (!judgement) return true;
    const final = this.#around(ids, current);
    if (isSameInput(final, judgement.manifests)) return true;
    const { verdict, states } = this.#judgeTogether(original, final);
    if (verdict === 'crowded') {
      fix.sharedRoom = namesOf(final);
      return true;
    }
    fix.states = states;
    fix.onlyLikely ||= verdict === 'only-likely';
    return isGood(verdict);
  }

  /** Tries the fix without the others, because a reader may apply only this one. */
  #needsOf(
    { fix, ids, changes, judgement }: Choice,
    original: Manifests,
    groups: ReadonlySet<string>[],
  ): string[] {
    if (!judgement) return [];
    const changed = applyAll(changes, original);
    const around = fix.sharedRoom.length > 0 ? ids : idsOf(this.#around(ids, changed));
    const others = groups.filter((group) => ![...group].some((id) => ids.has(id)));
    const isHarmful = (group: ReadonlySet<string>) =>
      this.#canBreak(ids, this.#select(changed, new Set([...around, ...group])));
    const harmful = others.filter(isHarmful);
    // Some ways need two drains that never end.
    if (harmful.length === 0 && this.#options.model.parallelDrains > 1 && others.length > 1) {
      const all = new Set(others.flatMap((group) => [...group]));
      if (isHarmful(all)) harmful.push(all);
    }
    return harmful.flatMap((group) => namesOf(this.#select(original, group)));
  }

  #canBreak(ids: ReadonlySet<string>, manifests: Manifests): boolean {
    const own = this.#select(manifests, ids);
    const { found, blocked, unfinished } = new Runner(this.#nodes, this.#options, this.#allowance).run(
      manifests,
    );
    const isOwn = ({ property, stepper: { world } }: Way) =>
      property.kind === 'outage'
        ? own.services.includes(world.services[property.service]!.spec)
        : property.kind === 'stuck-workload' &&
          own.workloads.includes(world.workloads[property.workload]!.spec);
    return (
      unfinished.length > 0 ||
      blocked.some(({ workload }) => own.workloads.includes(workload)) ||
      found.some(({ ways, unlikely }) => !unlikely && ways.some(isOwn))
    );
  }

  #fixGroup(ids: ReadonlySet<string>, current: Manifests, others: Others, isHopeless: boolean): Choice {
    const group = this.#select(current, ids);
    const workloads = namesOf(group);
    let tried = 0;
    const nothing = (complete: boolean): Choice => ({
      fix: { ...noFix(workloads, tried), complete },
      ids,
      changes: [],
      changed: current,
      judgement: null,
    });
    if (isHopeless) return nothing(true);
    const inTwoSteps = this.#applyInTwoSteps(group);
    if (inTwoSteps) {
      const fix = { ...noFix(workloads, 0), ...inTwoSteps };
      return { fix, ids, changes: [], changed: current, judgement: null };
    }
    let fallback: Choice | null = null;
    for (const changes of combinations(listCandidates(group, current, this.#nodes))) {
      if (!this.#hasAllowance()) return fallback ?? nothing(false);
      const changed = keepOldTemplates(current, applyAll(changes, current));
      if (changes.some(({ isUseful }) => isUseful?.(changed) === false)) continue;
      const judgement = this.#judgeChange(current, changed, ids, others, fallback !== null);
      const isLikelyOnly = judgement.verdict === 'only-likely';
      const value = valueOf(judgement);
      if (value > valueOf(fallback?.judgement)) {
        const choice = {
          fix: {
            workloads,
            needs: [],
            sharedRoom: judgement.sharedRoom,
            changes: changes.map(({ title }) => title),
            patch: renderPatch(
              changes.flatMap((change) => change.patch(changed)),
              ({ kind, metadata: { name, namespace = 'default' } }) =>
                kind === 'PodDisruptionBudget' &&
                !current.budgets.some((budget) => budget.name === name && budget.namespace === namespace),
            ),
            steps: [
              ...changes.flatMap((change) => change.steps ?? []),
              ...(judgement.first ? describeTwoSteps(judgement.first, changed) : []),
            ],
            rollouts: namesOf({ ...changed, workloads: restarted(current, changed) }),
            onlyLikely: isLikelyOnly,
            tried,
            states: judgement.states,
            complete: true,
          },
          ids,
          changes,
          changed,
          judgement,
        };
        if (value === BEST) return choice;
        fallback = choice;
      }
      tried++;
    }
    return fallback ?? nothing(true);
  }

  /** First the group alone, which is cheap and decides most cases, then with all workloads that it meets. */
  #judgeChange(
    current: Manifests,
    changed: Manifests,
    ids: ReadonlySet<string>,
    { later, open }: Others,
    onlyBetter: boolean,
  ): Judgement {
    const judgement = this.#judgeAround(current, changed, ids, later, onlyBetter);
    if (!isGood(judgement.verdict) || this.#drainsEnd(ids, changed, open)) return judgement;
    return { ...judgement, verdict: 'broken' };
  }

  #judgeAround(
    current: Manifests,
    changed: Manifests,
    ids: ReadonlySet<string>,
    later: ReadonlySet<string>,
    onlyBetter: boolean,
  ): Judgement {
    const alone = this.#judgeWithRollout(current, this.#select(changed, ids));
    if (!isGood(alone.verdict) || (onlyBetter && alone.verdict !== 'holds')) return alone;
    const around = this.#around(ids, changed);
    const met = [...idsOf(around)];
    if (met.length === ids.size || met.some((id) => later.has(id))) return alone;
    const together = this.#judgeTogether(current, around);
    if (together.verdict === 'crowded') return { ...alone, manifests: around, sharedRoom: namesOf(around) };
    if (together.verdict !== 'holds') return together;
    return { ...together, verdict: alone.verdict, first: together.first ?? alone.first };
  }

  #judgeTogether(old: Manifests, changed: Manifests): Judgement {
    const isKnown = this.#crowded.some((known) => isSameInput(known, changed));
    if (isKnown) return { verdict: 'crowded', states: 0, manifests: changed, sharedRoom: [], first: null };
    const judgement = this.#judgeWithRollout(old, changed, this.#allowance.part(TOGETHER_SHARE));
    if (judgement.verdict === 'crowded') this.#crowded.push(changed);
    return judgement;
  }

  /**
   * Whether two drains at the same time cannot wait for each other: one for these workloads, one for another group that
   * needs no fix or has one. Such groups have nothing else in common, so `#around` leaves them out.
   */
  #drainsEnd(ids: ReadonlySet<string>, input: Manifests, open: ReadonlySet<string>): boolean {
    if (this.#options.model.parallelDrains < 2) return true;
    const manifests = this.#withoutBlocked(input);
    const groups = splitGroups(manifests, this.#nodes, this.#options.model);
    const isOwn = (group: Manifests) => [...idsOf(group)].some((id) => ids.has(id));
    const own = groups.filter(isOwn);
    if (!own.some((group) => this.#isLatentBlocker(group))) return true;
    const others = groups.filter(
      (group) =>
        !isOwn(group) && ![...idsOf(group)].some((id) => open.has(id)) && this.#isLatentBlocker(group),
    );
    // More than two drains can form longer circles.
    const sets =
      this.#options.model.parallelDrains > 2 && others.length > 0 ? [others] : others.map((one) => [one]);
    // A run looks for such drains only with the likely placements, unless it takes all from the start.
    const placement = this.#options.placement === 'any' ? 'any' : 'likely';
    return sets.every((set) => {
      const members = new Set([...own, ...set].flatMap((group) => [...idsOf(group)]));
      const { verdict } = this.#judge(this.#select(manifests, members), { ...this.#options, placement });
      return isGood(verdict);
    });
  }

  #isLatentBlocker(group: Manifests): boolean {
    const known = this.#latent.find(({ input }) => isSameInput(input, group));
    if (known) return known.isLatent;
    const isLatent = listLatentBlockers([group], this.#nodes, this.#options, this.#allowance).length > 0;
    this.#latent.push({ input: group, isLatent });
    return isLatent;
  }

  /** The workloads together with all that can influence them, as a search of these manifests would find them. */
  #around(ids: ReadonlySet<string>, input: Manifests): Manifests {
    const manifests = this.#withoutBlocked(input);
    const groups = splitGroups(manifests, this.#nodes, this.#options.model).map(idsOf);
    const members = groups.filter((group) => [...group].some((id) => ids.has(id)));
    return this.#select(manifests, new Set(members.flatMap((group) => [...group])));
  }

  #withoutBlocked(manifests: Manifests): Manifests {
    if (this.#blocked.size === 0) return manifests;
    const known = this.#running.get(manifests);
    if (known) return known;
    const running = listBlocked(manifests, this.#nodes, this.#options, this.#allowance)
      .filter((workload) => this.#blocked.has(idOf(workload)))
      .reduce((rest, workload) => without(rest, workload), manifests);
    this.#running.set(manifests, running);
    return running;
  }

  #select(manifests: Manifests, ids: ReadonlySet<string>): Manifests {
    const members = new Set(manifests.workloads.filter((workload) => ids.has(idOf(workload))));
    return restrict(manifests, compileWorld(manifests, this.#nodes, this.#options.model), members);
  }

  /**
   * `changed` can be a part of `old`. The step from one to the other has to work, too, wherever the pods are now: the
   * old ones still follow the old rules.
   */
  #judgeWithRollout(old: Manifests, changed: Manifests, allowance = this.#allowance): Judgement {
    const judgement = this.#judge(changed, this.#options, allowance);
    // With a change to check, the search begins with what runs already.
    if (!isGood(judgement.verdict) || changed.before || isSameInput(old, changed)) return judgement;
    const verdict = this.#judgeStep(applied(old, changed), allowance);
    if (isGood(verdict)) return judgement;
    const first = withOldSizes(old, changed);
    const isSafe =
      first &&
      isGood(this.#judgeStep(applied(old, first), allowance)) &&
      isGood(this.#judgeStep(applied(first, changed), allowance));
    return isSafe ? { ...judgement, first } : { ...judgement, verdict };
  }

  /** Whether the change comes to its end and keeps the services up, when nothing else happens. */
  #judgeStep(change: Manifests, allowance = this.#allowance): Verdict {
    const model = { ...this.#options.model, events: NO_EVENTS, budget: 0 };
    return this.#judge(change, { ...this.#options, model, placement: 'any' }, allowance).verdict;
  }

  /** Whether the change that is checked needs no other manifests, only a rollout that ends before the sizes change. */
  #applyInTwoSteps(group: Manifests): Pick<Fix, 'changes' | 'steps' | 'states'> | null {
    const first = group.before && withOldSizes(group.before, group);
    if (!first) return null;
    const final = atRest(group);
    const isSafe = isGood(this.#judgeStep(first)) && isGood(this.#judgeStep(applied(atRest(first), final)));
    if (!isSafe) return null;
    const { verdict, states } = this.#judge(final);
    if (verdict !== 'holds') return null;
    return {
      changes: ['the same manifests, applied in two steps instead of one'],
      steps: describeTwoSteps(first, group),
      states,
    };
  }

  #hasAllowance(): boolean {
    return this.#allowance.hasTime() && this.#allowance.states > 0;
  }

  #judge(manifests: Manifests, options = this.#options, allowance = this.#allowance): Judgement {
    const runner = new Runner(this.#nodes, options, allowance, { stopAtFirst: true });
    const { found, blocked, unfinished, states } = runner.run(manifests);
    const say = (verdict: Verdict): Judgement => ({
      verdict,
      states,
      manifests,
      sharedRoom: [],
      first: null,
    });
    if (blocked.length > 0 || found.some(({ ways, unlikely }) => ways.length > 0 && !unlikely)) {
      return say('broken');
    }
    if (unfinished.some(({ part }) => part !== 'shared-room' && part !== 'unlikely-placements'))
      return say('unknown');
    if (unfinished.some(({ part }) => part === 'shared-room')) return say('crowded');
    if (found.some(({ ways }) => ways.length > 0)) return say('only-likely');
    return say(unfinished.length > 0 ? 'unknown' : 'holds');
  }
}

function openGroups(groups: ReadonlySet<string>[], choices: Choice[]): ReadonlySet<string> {
  const fixed = new Set(choices.flatMap(({ ids, judgement }) => (judgement ? [...ids] : [])));
  return new Set(groups.flatMap((group) => [...group].filter((id) => !fixed.has(id))));
}

function applyAll(changes: Candidate[], manifests: Manifests): Manifests {
  return changes.reduce((changed, { apply }) => apply(changed), manifests);
}

function idsOf({ workloads }: Manifests): ReadonlySet<string> {
  return new Set(workloads.map(idOf));
}

const BEST = 3;

/** A fix that holds comes before one that needs a likely placement, and one step before two. */
function valueOf(judgement: Judgement | null | undefined): number {
  if (!judgement || !isGood(judgement.verdict)) return 0;
  if (judgement.verdict === 'only-likely') return 1;
  return judgement.first ? 2 : BEST;
}

function isGood(verdict: Verdict): boolean {
  return verdict === 'holds' || verdict === 'only-likely';
}

/** Objects that no change touched are the same objects in memory. */
function isSameInput(a: Manifests, b: Manifests): boolean {
  const lists = ['workloads', 'services', 'budgets', 'autoscalers', 'quotas'] as const;
  return lists.every(
    (list) =>
      a[list].length === b[list].length && a[list].every((object, index) => object === b[list][index]),
  );
}

function noFix(workloads: string[], tried: number): Fix {
  return {
    workloads,
    needs: [],
    sharedRoom: [],
    changes: null,
    patch: '',
    steps: [],
    rollouts: [],
    onlyLikely: false,
    tried,
    states: 0,
    complete: true,
  };
}

/** All sets of at most three changes that do not exclude each other: first those that keep a rule about zones, then the cheapest. */
function combinations(candidates: Candidate[]): Candidate[][] {
  const sets: Candidate[][] = [];
  const extend = (chosen: Candidate[], from: number) => {
    if (chosen.length > 0) sets.push(chosen);
    if (chosen.length === MOST_CHANGES) return;
    for (let index = from; index < candidates.length; index++) {
      const next = candidates[index]!;
      if (!chosen.some(({ touches }) => touches === next.touches)) extend([...chosen, next], index + 1);
    }
  };
  extend([], 0);
  const costOf = (set: Candidate[]) => set.reduce((total, { cost }) => total + cost, 0);
  const losses = (set: Candidate[]) => Number(set.some(({ givesUpZones }) => givesUpZones));
  return sets.sort((a, b) => losses(a) - losses(b) || costOf(a) - costOf(b) || a.length - b.length);
}
