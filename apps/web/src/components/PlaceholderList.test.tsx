import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { PROMPT_PLACEHOLDERS } from '@agentdesk/contracts';
import { PlaceholderList } from './PlaceholderList';

describe('PlaceholderList', () => {
  it('renders every placeholder with its meaning, sample and an Insert button', () => {
    render(<PlaceholderList missing={[]} onInsert={() => {}} />);
    const rows = screen.getAllByRole('listitem');
    expect(rows).toHaveLength(PROMPT_PLACEHOLDERS.length);
    PROMPT_PLACEHOLDERS.forEach((p, i) => {
      const row = within(rows[i]!);
      expect(row.getByText(p.token)).toBeInTheDocument();
      expect(row.getByText(p.meaning)).toBeInTheDocument();
      expect(row.getByText(`Sample: ${p.sample}`)).toBeInTheDocument();
      expect(row.getByRole('button', { name: `Insert ${p.token}` })).toBeEnabled();
      expect(row.getByText('present')).toBeInTheDocument();
    });
  });

  it('marks only the missing placeholder as missing', () => {
    render(<PlaceholderList missing={['{{ticket_url}}']} onInsert={() => {}} />);
    const rows = screen.getAllByRole('listitem');
    expect(screen.getAllByText('missing')).toHaveLength(1);
    expect(screen.getAllByText('present')).toHaveLength(2);
    expect(within(rows[0]!).getByText('missing')).toBeInTheDocument();
    expect(within(rows[1]!).getByText('present')).toBeInTheDocument();
    expect(within(rows[2]!).getByText('present')).toBeInTheDocument();
  });

  it('reports the token when Insert is pressed', async () => {
    const onInsert = vi.fn();
    render(<PlaceholderList missing={['{{repository}}']} onInsert={onInsert} />);
    await userEvent.click(screen.getByRole('button', { name: 'Insert {{repository}}' }));
    expect(onInsert).toHaveBeenCalledExactlyOnceWith('{{repository}}');
  });

  it('offers only the repository for a schedule prompt', () => {
    render(<PlaceholderList type="schedule" missing={[]} onInsert={() => {}} />);
    const rows = screen.getAllByRole('listitem');
    expect(rows).toHaveLength(1);
    expect(within(rows[0]!).getByText('{{repository}}')).toBeInTheDocument();
  });
});
