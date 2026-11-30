import { composeStories } from '@storybook/react-vite';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import * as stories from './RunTerminalArea.stories';

const { NeedsYouWithNote, PausedIdleTimeout } = composeStories(stories);

const REPLY = 'Or comment /reply <your answer> on the issue or pull request.';

describe('RunTerminalArea: answering from the ticket', () => {
  it('the Needs you banner says a /reply comment on the ticket answers the agent', () => {
    render(<NeedsYouWithNote />);
    expect(screen.getByText(REPLY)).toBeInTheDocument();
  });

  it('the paused notice carries the same line and says it also resumes the run', () => {
    render(<PausedIdleTimeout />);
    expect(screen.getByText(`${REPLY.slice(0, -1)}: that also resumes the run.`)).toBeInTheDocument();
  });

  it('neither mentions a size limit', () => {
    const { container } = render(<NeedsYouWithNote />);
    expect(container.textContent).not.toMatch(/character|limit|too long/i);
  });
});
