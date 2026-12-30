import type {
  IsolatedCommand,
  IsolatedInput,
  IsolatedValue,
} from './isolated-contract';

// This module and the interpreter have no runtime imports. Extension input
// can only select these bounded operations, never an object path or callback.
export function isolatedReads(command: IsolatedCommand) {
  const features: string[] = [];
  const keys: string[] = [];
  let platform = false;
  for (const step of command.steps) {
    if (step.op === 'feature' && !features.includes(step.name))
      features.push(step.name);
    if (step.op === 'platform') platform = true;
    if (step.op === 'read' && !keys.includes(step.key)) keys.push(step.key);
  }
  return { features, keys, platform };
}

export type IsolatedBridgeValues = {
  features: boolean[];
  values: (IsolatedValue | null)[];
  platform: string | null;
};
export type IsolatedResult = { output: IsolatedValue; save?: IsolatedValue };
export type IsolatedInbound =
  | { kind: 'evaluate'; command: IsolatedCommand }
  | { kind: 'values'; values: IsolatedBridgeValues };
export type IsolatedOutbound =
  | { kind: 'read'; request: ReturnType<typeof isolatedReads> }
  | { kind: 'review'; result: IsolatedResult }
  | { kind: 'error' };

function failed(): never {
  throw new Error('Invalid isolated expression');
}
export function evaluateIsolated(
  command: IsolatedCommand,
  values: IsolatedBridgeValues
): IsolatedResult {
  const requests = isolatedReads(command);
  const vars = new Map<string, IsolatedValue>();
  const load = (input: IsolatedInput) =>
    typeof input === 'object' ? (vars.get(input.from) ?? failed()) : input;
  for (const step of command.steps) {
    let value: IsolatedValue;
    switch (step.op) {
      case 'platform':
        value = values.platform ?? failed();
        break;
      case 'feature':
        value =
          values.features[requests.features.indexOf(step.name)] ?? failed();
        break;
      case 'read':
        value = values.values[requests.keys.indexOf(step.key)] ?? step.fallback;
        break;
      case 'add': {
        const a = load(step.left);
        const b = load(step.right);
        if (
          typeof a !== 'number' ||
          typeof b !== 'number' ||
          !Number.isSafeInteger(a + b)
        )
          failed();
        value = a + b;
        break;
      }
      case 'text':
        value = step.parts.map(load).join('');
        if (value.length > 512) failed();
        break;
      case 'choose': {
        const when = load(step.when);
        if (typeof when !== 'boolean') failed();
        value = load(when ? step.yes : step.no);
        break;
      }
      default:
        failed();
    }
    vars.set(step.as, value);
  }
  const output = load(command.result);
  return command.save ? { output, save: load(command.save.value) } : { output };
}
