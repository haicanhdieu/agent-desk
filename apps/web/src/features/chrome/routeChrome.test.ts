import { describe, expect, it } from 'vitest';
import { agentItemOf, connectionOfPeoplePath } from './routeChrome';

describe('agentItemOf', () => {
  it('marks the agent key without a tab (it has no menu item)', () => {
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

describe('connectionOfPeoplePath', () => {
  it('names the connection of a project Provider users address', () => {
    expect(connectionOfPeoplePath('/o/acme/p/p1/desk/connections/c1/people')).toBe('c1');
    expect(connectionOfPeoplePath('/o/acme/p/p1/desk/connections/c%201/people')).toBe('c 1');
  });

  it.each([
    '/o/acme/p/p1/desk/connections',
    '/o/acme/p/p1/desk/connections/c1',
    '/o/acme/p/p1/desk/connections/c1/people/extra',
    '/o/acme/settings/connections/c1/people',
    '/o/acme/p/p1/desk/agent/c1/people',
    '/o/acme/p/p1/desk/connections/%E0%A4%A/people',
  ])('names nothing for %s', (path) => {
    expect(connectionOfPeoplePath(path)).toBeUndefined();
  });
});
