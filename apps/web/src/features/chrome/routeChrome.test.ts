import { describe, expect, it } from 'vitest';
import { agentItemOf } from './routeChrome';

describe('agentItemOf', () => {
  it('marks Agents without a tab', () => {
    expect(agentItemOf(undefined)).toBe('agent');
  });

  it.each([
    ['github', 'agentGithub'],
    ['limits', 'agentLimits'],
    ['danger', 'agentDanger'],
  ] as const)('marks the item for tab=%s', (tab, item) => {
    expect(agentItemOf(tab)).toBe(item);
  });
});
