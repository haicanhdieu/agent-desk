import type {
  DerivedConcurrencyInput,
  EffectiveProjectNodeInput,
  FiguresInput,
  ResourceFigures,
  TenantNode,
} from './types';

export function derivedMaxConcurrentRuns(_input: DerivedConcurrencyInput): number | null {
  throw new Error('not implemented: replaced by Task 5');
}

export function figures(_input: FiguresInput): ResourceFigures {
  throw new Error('not implemented: replaced by Task 5');
}

export function effectiveProjectNode(_input: EffectiveProjectNodeInput): TenantNode {
  throw new Error('not implemented: replaced by Task 5');
}
