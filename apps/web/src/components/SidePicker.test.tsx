import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { setupConnections } from '@/mocks/dto/boards';
import { projectConnectionItems } from '@/mocks/dto/connections';
import { providerFixtures } from '@/mocks/dto/providers';
import { SidePicker, type SidePickerProps } from './SidePicker';

const { githubBoth, jiraBoardOnly, githubRepositoryOnly, githubNeedsReconnect, trelloUnavailable } =
  projectConnectionItems;
const all = [githubBoth, jiraBoardOnly, githubRepositoryOnly, githubNeedsReconnect, trelloUnavailable];
const repos = [
  { path: 'harbor-labs/invoicer-api', label: 'harbor-labs/invoicer-api' },
  { path: 'harbor-labs/invoicer-web', label: 'harbor-labs/invoicer-web' },
];

const props = (over: Partial<SidePickerProps> = {}): SidePickerProps => ({
  side: 'code',
  connections: all,
  providers: providerFixtures,
  value: { connectionId: githubBoth.id, path: null },
  items: { state: 'ready', list: repos },
  onConnectionChange: vi.fn(),
  onPathChange: vi.fn(),
  ...over,
});

const open = (name = 'Repository') => userEvent.click(screen.getByRole('button', { name: new RegExp(`^${name}`) }));

describe('SidePicker', () => {
  it('BR-17: the Repository picker offers only connections that have the repository type', () => {
    render(<SidePicker {...props()} />);
    const options = screen.getAllByRole('option').map((o) => o.textContent);
    expect(options).toEqual(['GitHub · harbor-labs', 'GitHub · harbor-labs', 'GitHub · harbor-labs']);
    expect(screen.queryByRole('option', { name: /Jira/ })).toBeNull();
    expect(screen.queryByRole('option', { name: /Trello/ })).toBeNull();
  });

  it('BR-17: the Board picker offers only connections that have the board type', () => {
    const codeOnly = { ...setupConnections.githubCodeOnly, usedBy: { code: true, board: false } };
    render(
      <SidePicker
        {...props({
          side: 'board',
          connections: [...all, codeOnly],
          value: { connectionId: jiraBoardOnly.id, path: null },
        })}
      />,
    );
    const options = screen.getAllByRole('option');
    expect(options).toHaveLength(5);
    expect(screen.getByRole('option', { name: 'Jira · harbor-labs.atlassian.net' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Trello · Harbor Labs' })).toBeInTheDocument();
    expect(options.map((o) => o.getAttribute('value'))).not.toContain(codeOnly.id);
  });

  it('lists the repositories as a radio group and reports the pick', async () => {
    const onPathChange = vi.fn();
    render(<SidePicker {...props({ onPathChange })} />);
    expect(screen.getByRole('combobox', { name: 'Connected plugin' })).toHaveValue(githubBoth.id);
    await open();
    const group = screen.getByRole('radiogroup', { name: 'Repository' });
    expect(group).toBeInTheDocument();
    await userEvent.click(screen.getByRole('radio', { name: 'harbor-labs/invoicer-web' }));
    expect(onPathChange).toHaveBeenCalledWith('harbor-labs/invoicer-web');
  });

  it('preselects the current path', async () => {
    render(<SidePicker {...props({ value: { connectionId: githubBoth.id, path: 'harbor-labs/invoicer-api' } })} />);
    await open();
    expect(screen.getByRole('radio', { name: 'harbor-labs/invoicer-api' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'harbor-labs/invoicer-web' })).not.toBeChecked();
  });

  it('BR-53: a plugin change empties the choice and the old list is gone', async () => {
    const lists: Record<string, SidePickerProps['items']> = {
      [githubBoth.id]: { state: 'ready', list: repos },
      [githubRepositoryOnly.id]: { state: 'ready', list: [{ path: 'other/repo', label: 'other/repo' }] },
    };
    function Harness() {
      const [value, setValue] = useState<SidePickerProps['value']>({
        connectionId: githubBoth.id,
        path: 'harbor-labs/invoicer-api',
      });
      return (
        <SidePicker
          {...props({
            value,
            items: lists[value.connectionId ?? ''] ?? { state: 'loading', list: [] },
            onConnectionChange: (id) => setValue({ connectionId: id, path: null }),
            onPathChange: (path) => setValue((cur) => ({ ...cur, path })),
          })}
        />
      );
    }
    render(<Harness />);
    await open();
    expect(screen.getByRole('radio', { name: 'harbor-labs/invoicer-api' })).toBeChecked();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Connected plugin' }), githubRepositoryOnly.id);
    await open();
    expect(screen.queryByRole('radio', { name: 'harbor-labs/invoicer-api' })).toBeNull();
    expect(screen.getByRole('radio', { name: 'other/repo' })).not.toBeChecked();
  });

  it('empties the path itself when the plugin changes', async () => {
    const onConnectionChange = vi.fn();
    const onPathChange = vi.fn();
    render(<SidePicker {...props({ onConnectionChange, onPathChange })} />);
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Connected plugin' }), githubRepositoryOnly.id);
    expect(onConnectionChange).toHaveBeenCalledWith(githubRepositoryOnly.id);
    expect(onPathChange).toHaveBeenCalledWith('');
  });

  it('a name with markup renders as text', async () => {
    const { container } = render(
      <SidePicker
        {...props({ items: { state: 'ready', list: [{ path: 'x', label: '<img src=x onerror=alert(1)>' }] } })}
      />,
    );
    await open();
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeInTheDocument();
  });

  it('loading: a busy status and no list', () => {
    render(<SidePicker {...props({ items: { state: 'loading', list: [] } })} />);
    expect(screen.getByRole('status', { name: 'Loading repositories' })).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByRole('radiogroup')).toBeNull();
  });

  it('error: says the list could not be loaded', () => {
    render(<SidePicker {...props({ items: { state: 'error', list: [] } })} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load repositories');
  });

  it('empty repositories: names it and gives the hint', () => {
    render(<SidePicker {...props({ items: { state: 'ready', list: [] } })} />);
    expect(screen.getByText('No repositories found')).toBeInTheDocument();
    expect(
      screen.getByText(
        'This plugin has no repository this project can use. Check what the connection can access, then try again.',
      ),
    ).toBeInTheDocument();
  });

  it('empty boards: the same hint for a board', () => {
    render(
      <SidePicker
        {...props({
          side: 'board',
          value: { connectionId: jiraBoardOnly.id, path: null },
          items: { state: 'ready', list: [] },
        })}
      />,
    );
    expect(screen.getByText('No boards found')).toBeInTheDocument();
    expect(
      screen.getByText(
        'This plugin has no board this project can use. Check what the connection can access, then try again.',
      ),
    ).toBeInTheDocument();
  });

  it('a connection that needs reconnect shows the notice and no list', () => {
    render(<SidePicker {...props({ value: { connectionId: githubNeedsReconnect.id, path: null } })} />);
    expect(screen.getByText('Needs reconnect')).toBeInTheDocument();
    expect(screen.queryByRole('radiogroup')).toBeNull();
  });

  it('an unavailable connection shows the notice and no list', () => {
    render(<SidePicker {...props({ side: 'board', value: { connectionId: trelloUnavailable.id, path: null } })} />);
    expect(screen.getByText('Trello is unavailable')).toBeInTheDocument();
    expect(screen.queryByRole('radiogroup')).toBeNull();
  });

  const many = (count: number): SidePickerProps['items'] => ({
    state: 'ready',
    list: Array.from({ length: count }, (_, i) => ({ path: `org/repo-${i + 1}`, label: `org/repo-${i + 1}` })),
  });
  const search = () => screen.getByRole('searchbox', { name: 'Search repositories' });

  it('a list of 8 items has no search box', async () => {
    render(<SidePicker {...props({ items: many(8) })} />);
    await open();
    expect(screen.getAllByRole('radio')).toHaveLength(8);
    expect(screen.queryByRole('searchbox')).toBeNull();
  });

  it('a list of 9 items has a search box', async () => {
    render(<SidePicker {...props({ items: many(9) })} />);
    await open();
    expect(search()).toBeInTheDocument();
  });

  it('the search filters the list, ignoring case', async () => {
    render(<SidePicker {...props({ items: many(9) })} />);
    await open();
    await userEvent.type(search(), 'REPO-9');
    expect(screen.getAllByRole('radio')).toHaveLength(1);
    expect(screen.getByRole('radio', { name: 'org/repo-9' })).toBeInTheDocument();
  });

  it('a search with no match says so and lists nothing', async () => {
    render(<SidePicker {...props({ items: many(9) })} />);
    await open();
    await userEvent.type(search(), 'zzz');
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.getByText('Nothing matches your search.')).toBeInTheDocument();
  });

  it('the search box and the no-match line are outside the radio group', async () => {
    render(<SidePicker {...props({ items: many(9) })} />);
    await open();
    const group = () => screen.queryByRole('radiogroup', { name: 'Repository' });
    expect(group()).not.toContainElement(search());
    await userEvent.type(search(), 'zzz');
    const none = screen.getByText('Nothing matches your search.');
    expect(group()?.contains(none) ?? false).toBe(false);
  });

  it('#495: a saved board that the list no longer has keeps its name on the closed control', () => {
    render(
      <SidePicker
        {...props({
          side: 'board',
          value: { connectionId: jiraBoardOnly.id, path: '10007' },
          savedPick: { path: '10007', label: 'Invoicer delivery' },
        })}
      />,
    );
    expect(screen.getByRole('button', { name: /^Board/ })).toHaveTextContent('Invoicer delivery');
    expect(screen.getByRole('button', { name: /^Board/ })).not.toHaveTextContent('10007');
  });

  it('#729: closed it shows only the picked repository; opening it lists them, and a pick closes it', async () => {
    const onPathChange = vi.fn();
    render(<SidePicker {...props({ value: { connectionId: githubBoth.id, path: repos[0].path }, onPathChange })} />);
    const trigger = screen.getByRole('button', { name: /^Repository/ });
    expect(trigger).toHaveTextContent('harbor-labs/invoicer-api');
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByText('harbor-labs/invoicer-web')).toBeNull();
    await userEvent.click(trigger);
    expect(screen.getAllByRole('radio')).toHaveLength(2);
    await userEvent.click(screen.getByRole('radio', { name: 'harbor-labs/invoicer-web' }));
    expect(onPathChange).toHaveBeenCalledWith('harbor-labs/invoicer-web');
    expect(screen.queryByRole('radio')).toBeNull();
  });

  for (const [keyName, keys] of [
    ['Enter', '{Enter}'],
    ['Space', ' '],
  ] as const) {
    it(`#729: ${keyName} on the focused card picks it when nothing is picked yet`, async () => {
      const onPathChange = vi.fn();
      render(<SidePicker {...props({ onPathChange })} />);
      await open();
      screen.getByRole('radio', { name: 'harbor-labs/invoicer-api' }).focus();
      await userEvent.keyboard(keys);
      expect(onPathChange).toHaveBeenCalledExactlyOnceWith('harbor-labs/invoicer-api');
      expect(screen.queryByRole('radio')).toBeNull();
    });

    it(`#729: ${keyName} on a card picks it when a search hides the current pick`, async () => {
      const onPathChange = vi.fn();
      const value = { connectionId: githubBoth.id, path: 'org/repo-1' };
      render(<SidePicker {...props({ items: many(9), value, onPathChange })} />);
      await open();
      await userEvent.type(search(), 'repo-9');
      screen.getByRole('radio', { name: 'org/repo-9' }).focus();
      await userEvent.keyboard(keys);
      expect(onPathChange).toHaveBeenCalledExactlyOnceWith('org/repo-9');
      expect(screen.queryByRole('radio')).toBeNull();
    });
  }

  it('#729: closing the list empties the search', async () => {
    render(<SidePicker {...props({ items: many(9) })} />);
    await open();
    await userEvent.type(search(), 'repo-9');
    await userEvent.keyboard('{Escape}');
    await open();
    expect(search()).toHaveValue('');
    expect(screen.getAllByRole('radio')).toHaveLength(9);
  });
});
