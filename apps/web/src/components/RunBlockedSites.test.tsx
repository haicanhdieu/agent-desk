import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { blockedSites } from '@/mocks/runDetail';
import { RunBlockedSites, type BlockedSiteView } from './RunBlockedSites';

// The list's 220px height and its scroll need a layout: the mock e2e covers them.
describe('RunBlockedSites', () => {
  const list = () => screen.queryByRole('list', { name: 'Blocked sites' });

  it('starts expanded; Hide leaves the heading, the count and Show; Show brings the list back', async () => {
    const user = userEvent.setup();
    render(<RunBlockedSites {...blockedSites.few} />);
    const hide = screen.getByRole('button', { name: 'Hide Blocked sites' });
    expect(hide).toHaveAttribute('aria-expanded', 'true');
    expect(list()).toBeVisible();

    await user.click(hide);
    const show = screen.getByRole('button', { name: 'Show Blocked sites' });
    expect(show).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText('Blocked sites')).toBeVisible();
    expect(screen.getByText('3 sites')).toBeVisible();
    expect(list()).toBeNull();
    expect(screen.queryByRole('navigation', { name: 'Blocked sites pages' })).toBeNull();

    await user.click(show);
    expect(list()).toBeVisible();
  });

  it('a new count moves the number while collapsed and does not open it', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<RunBlockedSites {...blockedSites.few} />);
    await user.click(screen.getByRole('button', { name: 'Hide Blocked sites' }));
    rerender(<RunBlockedSites {...blockedSites.few} count={4} />);
    expect(screen.getByText('4 sites')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Show Blocked sites' })).toHaveAttribute('aria-expanded', 'false');
    expect(list()).toBeNull();
  });

  it('the scroll box takes keyboard focus under its name, and the pages are below it', () => {
    render(<RunBlockedSites {...blockedSites.paged} />);
    const box = screen.getByRole('region', { name: 'Blocked sites list' });
    box.focus();
    expect(box).toHaveFocus();
    const pages = screen.getByRole('navigation', { name: 'Blocked sites pages' });
    expect(within(box).queryByRole('navigation')).toBeNull();
    expect(box.compareDocumentPosition(pages) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  const items = (sites: BlockedSiteView[]) => {
    render(<RunBlockedSites {...blockedSites.few} count={sites.length} state={{ kind: 'ready', sites }} />);
    return within(screen.getByRole('list', { name: 'Blocked sites' }))
      .getAllByRole('listitem')
      .map((item) => item.textContent);
  };
  const site = (profiles: BlockedSiteView['profiles'], kind: BlockedSiteView['kind'] = 'host'): BlockedSiteView => ({
    host: 'example.com',
    kind,
    profiles,
  });
  const setup = { profile: 'setup', kind: 'host' } as const;
  const agentPaths = { profile: 'agent', kind: 'path' } as const;

  it.each([
    ['one phase', site([setup]), 'example.com, Setup'],
    ['some paths', site([agentPaths], 'path'), 'example.com, Agent run (some paths)'],
    ['both phases', site([setup, agentPaths]), 'example.com, Setup, Agent run (some paths)'],
    ['both phases given in the other order', site([agentPaths, setup]), 'example.com, Setup, Agent run (some paths)'],
    ['no phase', site([]), 'example.com'],
    ['no phase, some paths', site([], 'path'), 'example.com, some paths'],
  ])('names the phases of a site: %s', (_, view, text) => {
    expect(items([view])).toEqual([text]);
  });
});
