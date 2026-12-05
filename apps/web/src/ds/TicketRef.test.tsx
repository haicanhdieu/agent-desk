import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { TicketRef } from './TicketRef';

const fakeBoard = { displayName: 'Fake Board', changeRequestLabel: 'Change request' };
const github = { displayName: 'GitHub', changeRequestLabel: 'Pull request' };
const gitlab = { displayName: 'GitLab', changeRequestLabel: 'Merge request' };

describe('TicketRef with a provider ref', () => {
  it('shows FB-12 verbatim with accessible name "Ticket FB-12"', () => {
    render(<TicketRef refText="FB-12" kind="issue" provider={fakeBoard} href="https://board.example/FB-12" />);
    expect(screen.getByText('FB-12')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Ticket FB-12' })).toHaveAttribute('href', 'https://board.example/FB-12');
  });

  it('a GitHub PR reads "#148" with name "Pull request #148"', () => {
    render(<TicketRef refText="#148" kind="pr" provider={github} href="https://github.com/x/y/pull/148" />);
    expect(screen.getByText('#148')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Pull request #148' })).toBeInTheDocument();
  });

  it('a GitLab merge request reads "!5" with name "Merge request !5"', () => {
    render(<TicketRef refText="!5" kind="pr" provider={gitlab} />);
    expect(screen.getByText('!5')).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText('Merge request')).toHaveClass('sr-only');
  });

  it('keeps a Jira key as given and adds no number or kind word to the visible text', () => {
    const { container } = render(<TicketRef refText="ABC-12" kind="issue" provider={fakeBoard} />);
    expect(container).toHaveTextContent('Ticket ABC-12');
    expect(screen.getByText('ABC-12')).toHaveClass('tref');
  });

  it('colours a merged change request and keeps its name', () => {
    render(
      <TicketRef refText="#148" kind="pr" provider={github} prState="merged" href="https://github.com/x/y/pull/148" />,
    );
    expect(screen.getByRole('link', { name: 'Merged Pull request #148' })).toBeInTheDocument();
  });
});
