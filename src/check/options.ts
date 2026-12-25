import { DEFAULT_OPTIONS, type ModelOptions } from '../model/options.ts';

export interface SearchOptions {
  model: ModelOptions;
  /** Limits for all searches of one command together. A state takes about 200 bytes. */
  maxStates: number;
  maxSeconds: number;
  /**
   * `likely`: the scheduler takes only nodes that its default scoring likes best. `any`: it takes any node that
   * passes its filters. `likely-first`: where the likely placements hold, the others get a search, too, and what
   * it finds is marked as unlikely.
   */
  placement: 'likely-first' | 'likely' | 'any';
}

export const DEFAULT_SEARCH: SearchOptions = {
  model: DEFAULT_OPTIONS,
  maxStates: 8_000_000,
  maxSeconds: 60,
  placement: 'likely-first',
};

export type PartialOptions = Partial<Omit<SearchOptions, 'model'>> & { model?: Partial<ModelOptions> };

export function completeOptions(options: PartialOptions): SearchOptions {
  return { ...DEFAULT_SEARCH, ...options, model: { ...DEFAULT_OPTIONS, ...options.model } };
}
