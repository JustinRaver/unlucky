import { InputError } from './errors.ts';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonRecord = { [key: string]: Json };

export function asRecord(input: Json | undefined, where: string): JsonRecord {
  if (input === undefined || input === null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) throw new InputError(`${where}: expected an object`);
  return input;
}

export function asArray(input: Json | undefined, where: string): Json[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new InputError(`${where}: expected a list`);
  return input;
}

export function asString(input: Json | undefined, where: string): string {
  if (typeof input !== 'string' || input === '') throw new InputError(`${where}: expected a text value`);
  return input;
}

export function asCount(input: Json | undefined, fallback: number, where: string): number {
  if (input === undefined || input === null) return fallback;
  if (typeof input !== 'number' || !Number.isInteger(input) || input < 0) {
    throw new InputError(`${where}: expected a whole number that is not negative`);
  }
  return input;
}

export function asChoice<T extends string>(
  input: Json | undefined,
  choices: readonly T[],
  fallback: T,
  where: string,
): T {
  if (input === undefined || input === null || input === '') return fallback;
  if (!choices.includes(input as T)) {
    throw new InputError(`${where}: "${String(input)}" is not one of ${choices.join(', ')}`);
  }
  return input as T;
}

export function asStringMap(input: Json | undefined, where: string): Record<string, string> {
  return Object.fromEntries(
    Object.entries(asRecord(input, where)).map(([key, value]) => {
      if (typeof value === 'object' && value !== null) {
        throw new InputError(`${where}.${key}: expected a text value`);
      }
      return [key, String(value)];
    }),
  );
}
