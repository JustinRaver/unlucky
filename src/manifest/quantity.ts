import { InputError } from './errors.ts';

const SUFFIXES: Record<string, number> = {
  n: 1e-9,
  u: 1e-6,
  m: 1e-3,
  '': 1,
  k: 1e3,
  M: 1e6,
  G: 1e9,
  T: 1e12,
  P: 1e15,
  E: 1e18,
  Ki: 2 ** 10,
  Mi: 2 ** 20,
  Gi: 2 ** 30,
  Ti: 2 ** 40,
  Pi: 2 ** 50,
  Ei: 2 ** 60,
};

/** https://kubernetes.io/docs/reference/kubernetes-api/common-definitions/quantity/ */
export function parseQuantity(input: unknown, where: string): number {
  const match = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*(Ki|Mi|Gi|Ti|Pi|Ei|[numkMGTPE]?)\s*$/.exec(
    String(input),
  );
  if (!match) throw new InputError(`${where}: "${String(input)}" is not a quantity`);
  return Number(match[1]) * SUFFIXES[match[2]!]!;
}

/** Resources are kept as integers: CPU in millicores, everything else in its base unit. */
export function parseResource(name: string, input: unknown, where: string): number {
  const amount = parseQuantity(input, where);
  return Math.ceil(name === 'cpu' ? roundNoise(amount * 1000) : roundNoise(amount));
}

function roundNoise(value: number): number {
  const nearest = Math.round(value);
  return Math.abs(value - nearest) < 1e-6 ? nearest : value;
}

export interface IntOrPercent {
  value: number;
  percent: boolean;
}

export function parseIntOrPercent(input: unknown, where: string): IntOrPercent {
  if (typeof input === 'number' && Number.isInteger(input) && input >= 0) {
    return { value: input, percent: false };
  }
  const match = /^(\d+)%$/.exec(String(input));
  if (!match) throw new InputError(`${where}: "${String(input)}" is neither a whole number nor a percentage`);
  return { value: Number(match[1]), percent: true };
}

/** https://github.com/kubernetes/apimachinery/blob/master/pkg/util/intstr/intstr.go GetScaledValueFromIntOrPercent */
export function scaledValue(amount: IntOrPercent, total: number, rounding: 'up' | 'down'): number {
  if (!amount.percent) return amount.value;
  const exact = (amount.value * total) / 100;
  return rounding === 'up' ? Math.ceil(exact) : Math.floor(exact);
}

export function formatIntOrPercent(amount: IntOrPercent): string {
  return amount.percent ? `${amount.value}%` : String(amount.value);
}
