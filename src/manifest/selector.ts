import { InputError } from './errors.ts';
import { asArray, asRecord, asString, asStringMap, type Json } from './access.ts';

export type Labels = Readonly<Record<string, string>>;

export interface Requirement {
  key: string;
  operator: 'In' | 'NotIn' | 'Exists' | 'DoesNotExist' | 'Gt' | 'Lt';
  values: string[];
}

/** An empty list of requirements selects everything; `null` selects nothing. */
export type Selector = Requirement[] | null;

const LABEL_OPERATORS = new Set(['In', 'NotIn', 'Exists', 'DoesNotExist']);
const NODE_OPERATORS = new Set([...LABEL_OPERATORS, 'Gt', 'Lt']);

/** https://kubernetes.io/docs/concepts/overview/working-with-objects/labels/#label-selectors */
export function parseLabelSelector(input: Json | undefined, where: string): Selector {
  if (input === undefined || input === null) return null;
  const selector = asRecord(input, where);
  return [
    ...selectorFromLabels(asStringMap(selector.matchLabels, `${where}.matchLabels`)),
    ...parseRequirements(selector.matchExpressions, `${where}.matchExpressions`, LABEL_OPERATORS),
  ];
}

export function parseNodeRequirements(input: Json | undefined, where: string): Requirement[] {
  return parseRequirements(input, where, NODE_OPERATORS);
}

function parseRequirements(input: Json | undefined, where: string, allowed: Set<string>): Requirement[] {
  return asArray(input, where).map((entry, index) => {
    const at = `${where}[${index}]`;
    const expression = asRecord(entry, at);
    const operator = asString(expression.operator, `${at}.operator`);
    if (!allowed.has(operator)) throw new InputError(`${at}.operator: "${operator}" is not valid here`);
    return {
      key: asString(expression.key, `${at}.key`),
      operator: operator as Requirement['operator'],
      values: asArray(expression.values, `${at}.values`).map(String),
    };
  });
}

export function selectorFromLabels(labels: Labels): Requirement[] {
  return Object.entries(labels).map(([key, value]) => ({ key, operator: 'In', values: [value] }));
}

export function matches(selector: Selector, labels: Labels): boolean {
  return selector !== null && selector.every((requirement) => meets(requirement, labels[requirement.key]));
}

function meets({ operator, values }: Requirement, actual: string | undefined): boolean {
  switch (operator) {
    case 'In':
      return actual !== undefined && values.includes(actual);
    case 'NotIn':
      return actual === undefined || !values.includes(actual);
    case 'Exists':
      return actual !== undefined;
    case 'DoesNotExist':
      return actual === undefined;
    case 'Gt':
      return actual !== undefined && Number(actual) > Number(values[0]);
    case 'Lt':
      return actual !== undefined && Number(actual) < Number(values[0]);
  }
}
