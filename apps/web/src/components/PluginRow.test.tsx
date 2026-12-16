import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PluginRow } from './PluginRow';

describe('PluginRow', () => {
  it('shows the kind chips in contract order whatever order the row lists them', () => {
    render(
      <table>
        <tbody>
          <PluginRow
            row={{
              id: 'github',
              kinds: ['repo', 'board'],
              displayName: 'GitHub',
              logo: 'github',
              enabled: true,
              explicit: true,
            }}
            onToggle={vi.fn()}
          />
        </tbody>
      </table>,
    );
    const chips = screen.getAllByText(/^(board|repo)$/).map((el) => el.textContent);
    expect(chips).toEqual(['board', 'repo']);
  });
});
