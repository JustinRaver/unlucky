import type { Manifests } from '../manifest/types.ts';
import { Step } from '../model/steps.ts';
import { isSameProperty, type Property } from '../search/search.ts';
import type { Found } from './run.ts';
import type { GroupResult, GroupSearch, Way } from './ways.ts';

/** A group of workloads that had a search of its own. */
export interface Searched {
  group: Manifests;
  ways: Way[];
}

interface Entry {
  /** In the numbers of the group; the way itself has those of its search. */
  property: Property;
  way: Way;
  /** `null` for a way that the search of the group alone found. */
  search: GroupSearch | null;
}

/** Collects what searches together with other groups say about the ways of one group. */
export class JointVerdict {
  readonly own: Searched;
  #entries: Entry[];

  constructor(own: Searched) {
    this.own = own;
    this.#entries = own.ways.map((way) => ({ property: way.property, way, search: null }));
  }

  /** `groups` are the ones of the search, in its order. */
  add(search: GroupSearch, result: GroupResult, groups: Manifests[]): void {
    const found = result.ways.flatMap((way): Entry[] => {
      const property = propertyOf(way.property, groups, this.own.group);
      return property ? [{ property, way, search }] : [];
    });
    const same = (entries: Entry[], { property }: Entry) =>
      entries.find((other) => isSameProperty(other.property, property));
    const kept = this.#entries.filter((known) => {
      if (isStuckDrain(known.way)) return true;
      const other = same(found, known);
      const isWrong = result.complete && needsDrainDone(known.way);
      if (!other) return !isWrong;
      return other.way.events === known.way.events || (other.way.events > known.way.events && !isWrong);
    });
    this.#entries = [...kept, ...found.filter((entry) => !same(kept, entry))];
  }

  /** Some way works only when a drain on it ends. */
  get needsDrainDone(): boolean {
    return this.#entries.some(({ way }) => !isStuckDrain(way) && needsDrainDone(way));
  }

  /** The limits did not allow to check these ways against all groups that can stop a drain. */
  doubt(): void {
    this.#entries = this.#entries.map((entry) =>
      needsDrainDone(entry.way) ? { ...entry, way: { ...entry.way, confirmed: false } } : entry,
    );
  }

  /** What is left of the ways that the group had alone. */
  get ownWays(): Way[] {
    return this.#entries.filter(({ search }) => search === null).map(({ way }) => way);
  }

  get jointWays(): Found[] {
    const bySearch = new Map<GroupSearch, Way[]>();
    for (const { search, way } of this.#entries) {
      if (search) bySearch.set(search, [...(bySearch.get(search) ?? []), way]);
    }
    return [...bySearch].map(([search, ways]) => ({ search, ways, unlikely: false, blockedDrain: true }));
  }
}

export function join(groups: Manifests[]): Manifests {
  return {
    ...groups[0]!,
    workloads: groups.flatMap(({ workloads }) => workloads),
    services: groups.flatMap(({ services }) => services),
    budgets: groups.flatMap(({ budgets }) => budgets),
    quotas: groups.flatMap(({ quotas }) => quotas),
  };
}

export function subsets<T>(items: T[], size: number): T[][] {
  if (size === 0) return [[]];
  return items.flatMap((item, index) =>
    subsets(items.slice(index + 1), size - 1).map((rest) => [item, ...rest]),
  );
}

/** A property of a joint search in the numbers of one of its groups; `null` when it belongs to another one. */
function propertyOf(property: Property, groups: Manifests[], own: Manifests): Property | null {
  const before = groups.slice(0, groups.indexOf(own));
  const shift = (list: 'services' | 'workloads', index: number) => {
    const local = index - before.reduce((sum, group) => sum + group[list].length, 0);
    return local >= 0 && local < own[list].length ? local : null;
  };
  if (property.kind === 'stuck-drain') return null;
  if (property.kind === 'outage') {
    const service = shift('services', property.service);
    return service === null ? null : { kind: 'outage', service };
  }
  const workload = shift('workloads', property.workload);
  return workload === null ? null : { kind: 'stuck-workload', workload };
}

export function isStuckDrain({ property }: Way): boolean {
  return property.kind === 'stuck-drain';
}

export function needsDrainDone({ trace }: Way): boolean {
  return trace.steps.some(({ step }) => step === Step.DrainDone);
}
