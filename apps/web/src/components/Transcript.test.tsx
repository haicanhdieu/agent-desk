import type { ComponentProps } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Transcript, isPrepend } from './Transcript';
import type { TranscriptItem } from './TranscriptThread';

const linkSafetySeen = vi.hoisted(() => [] as unknown[]);
vi.mock('streamdown', async (importOriginal) => {
  const real = await importOriginal<typeof import('streamdown')>();
  return {
    ...real,
    Streamdown: (props: ComponentProps<typeof real.Streamdown>) => {
      linkSafetySeen.push(props.linkSafety);
      return <real.Streamdown {...props} />;
    },
  };
});

const item = (over: Partial<TranscriptItem> & Pick<TranscriptItem, 'key' | 'kind'>): TranscriptItem => ({
  time: '14:13',
  text: '',
  truncated: false,
  ...over,
});

describe('Transcript', () => {
  it('passes the same linkSafety object on every render so Streamdown memoisation can hit', () => {
    linkSafetySeen.length = 0;
    const items = [item({ key: 'a', kind: 'agent', label: 'Claude', text: 'Hi' })];
    const { rerender } = render(<Transcript state="ready" items={items} />);
    rerender(<Transcript state="ready" items={items} />);
    expect(linkSafetySeen).toHaveLength(2);
    expect(linkSafetySeen[1]).toBe(linkSafetySeen[0]);
  });

  it('names who wrote each message for a screen reader, with its time', () => {
    render(
      <Transcript
        state="ready"
        items={[
          item({ key: 'a', kind: 'user', label: 'Prompt', time: '14:01', text: 'Review the PR' }),
          item({ key: 'b', kind: 'agent', label: 'Claude', time: '14:13', text: 'Done' }),
          item({ key: 'c', kind: 'user', label: 'You', time: '14:16', text: 'Thanks' }),
        ]}
      />,
    );
    const log = screen.getByRole('log', { name: 'Transcript of the agent conversation' });
    expect(within(log).getByText('Prompt')).toBeInTheDocument();
    expect(within(log).getByText('You')).toBeInTheDocument();
    expect(within(log).getByText('Claude')).toBeInTheDocument();
    expect(within(log).getByText('14:13')).toBeInTheDocument();
    expect(within(log).getByText('14:01')).toBeInTheDocument();
    expect(within(log).getByText('Review the PR')).toBeInTheDocument();
  });

  it('notices stand between the messages in order', () => {
    render(
      <Transcript
        state="ready"
        items={[
          item({ key: 'n1', kind: 'notice', text: 'Conversation compacted' }),
          item({ key: 'a', kind: 'agent', label: 'Claude', text: 'Hello' }),
          item({ key: 'n2', kind: 'notice', text: 'Transcript limit reached; later messages were not saved' }),
        ]}
      />,
    );
    const text = screen.getByRole('log').textContent ?? '';
    const places = ['Conversation compacted', 'Hello', 'Transcript limit reached'].map((t) => text.indexOf(t));
    expect(places).toEqual([...places].sort((a, b) => a - b));
    expect(places[0]).toBe(0);
  });

  it('renders Markdown in what the agent and a person wrote (headings, emphasis, lists, links, tables, code)', () => {
    const md = [
      '# Plan',
      '',
      'Some **bold** and `inline` text with a [link](https://example.com/x).',
      '',
      '- first',
      '- second',
      '',
      '| a | b |',
      '| - | - |',
      '| 1 | 2 |',
      '',
      '```ts',
      'const x = 1;',
      '```',
    ].join('\n');
    const { container } = render(
      <Transcript
        state="ready"
        items={[
          item({ key: 'a', kind: 'agent', label: 'Claude', text: md }),
          item({ key: 'b', kind: 'user', label: 'You', text: '## Ask\n\n1. one\n2. two' }),
        ]}
      />,
    );
    expect(screen.getByRole('heading', { name: 'Plan' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Ask' })).toBeInTheDocument();
    expect(container.querySelectorAll('ol li')).toHaveLength(2);
    expect(container.textContent).not.toContain('## Ask');
    expect(container.querySelector('strong')?.textContent).toBe('bold');
    expect(container.querySelector('p code')?.textContent).toBe('inline');
    const link = screen.getByRole('link', { name: 'link' });
    expect(link).toHaveAttribute('href', 'https://example.com/x');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', expect.stringContaining('noopener'));
    expect(container.querySelectorAll('ul li')).toHaveLength(2);
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'a' })).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: '2' })).toBeInTheDocument();
    expect(container.querySelector('pre')?.textContent).toContain('const x = 1;');
    expect(container.textContent).not.toContain('**bold**');
    expect(container.textContent).not.toContain('# Plan');
  });

  it('unsafe raw HTML in transcript text is never rendered, and images are never fetched', () => {
    const text = [
      '<script>alert(1)</script>',
      '<img src="https://evil.example/x.png" onerror="alert(1)">',
      '<a href="javascript:alert(1)" onclick="alert(1)">raw</a>',
      '',
      '![pic](https://evil.example/y.png)',
      '',
      '[bad](javascript:alert(1))',
    ].join('\n');
    const { container } = render(
      <Transcript state="ready" items={[item({ key: 'a', kind: 'agent', label: 'Claude', text })]} />,
    );
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('[onerror], [onclick]')).toBeNull();
    for (const a of Array.from(container.querySelectorAll('a'))) {
      expect(a.getAttribute('href') ?? '').not.toMatch(/^\s*javascript:/i);
    }
  });

  it("unsafe content in a person's message or a subagent's report is never rendered or fetched", async () => {
    const text = [
      '<script>alert(1)</script>',
      '<img src="https://evil.example/x.png" onerror="alert(1)">',
      '<a href="javascript:alert(1)" onclick="alert(1)">raw</a>',
      '',
      '![pic](https://evil.example/y.png)',
      '',
      '[bad](javascript:alert(1)) and [titled](javascript:alert(1) "t") and [ref][r]',
      '',
      '[r]: javascript:alert(1)',
    ].join('\n');
    const { container } = render(
      <Transcript
        state="ready"
        items={[
          item({ key: 'a', kind: 'user', label: 'You', text }),
          item({ key: 'b', kind: 'notice', text: '● Agent finished', result: { text, report: true } }),
        ]}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: /^… \+/ }));
    expect(screen.getAllByText(/<script>alert\(1\)<\/script>/)).toHaveLength(2);
    expect(container.querySelector('script, img, [onerror], [onclick]')).toBeNull();
    for (const a of Array.from(container.querySelectorAll('a'))) {
      expect(a.getAttribute('href') ?? '').not.toMatch(/^\s*javascript:/i);
    }
  });

  it('a truncated entry ends with … (cut)', () => {
    render(
      <Transcript
        state="ready"
        items={[
          item({ key: 'a', kind: 'agent', label: 'Claude', text: 'Long', truncated: true }),
          item({ key: 'b', kind: 'agent', label: 'Claude', text: 'Short', truncated: false }),
        ]}
      />,
    );
    expect(screen.getAllByText('… (cut)')).toHaveLength(1);
  });

  it('Show earlier messages calls onShowEarlier and is absent without hasEarlier', async () => {
    const onShowEarlier = vi.fn();
    const items = [item({ key: 'a', kind: 'agent', label: 'Claude', text: 'x' })];
    const { rerender } = render(<Transcript state="ready" items={items} hasEarlier onShowEarlier={onShowEarlier} />);
    await userEvent.click(screen.getByRole('button', { name: 'Show earlier messages' }));
    expect(onShowEarlier).toHaveBeenCalledTimes(1);
    rerender(<Transcript state="ready" items={items} onShowEarlier={onShowEarlier} />);
    expect(screen.queryByRole('button', { name: 'Show earlier messages' })).toBeNull();
  });

  it('loading is busy and labelled Loading the transcript', () => {
    render(<Transcript state="loading" items={[]} />);
    const status = screen.getByRole('status', { name: 'Loading the transcript' });
    expect(status).toHaveAttribute('aria-busy', 'true');
  });

  it('error shows the request id line only when set, and Retry calls onRetry', async () => {
    const onRetry = vi.fn();
    const { rerender } = render(<Transcript state="error" items={[]} requestId="01JDK8Q3V2" onRetry={onRetry} />);
    expect(screen.getByText("Couldn't load the transcript")).toBeInTheDocument();
    expect(screen.getByText('Request ID 01JDK8Q3V2')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    rerender(<Transcript state="error" items={[]} onRetry={onRetry} />);
    expect(screen.queryByText(/Request ID/)).toBeNull();
  });

  it('empty shows the heading with no body text', () => {
    const { container } = render(<Transcript state="ready" items={[]} />);
    expect(screen.getByRole('heading', { name: 'No conversation was saved for this run.' })).toBeInTheDocument();
    expect(container.querySelector('p')).toBeNull();
  });
});

describe('isPrepend', () => {
  it('is true only when the old first item is still in the list below new items', () => {
    expect(isPrepend(['b', 'c'], ['a', 'b', 'c'])).toBe(true);
    expect(isPrepend(['b', 'c'], ['b', 'c', 'd'])).toBe(false);
    expect(isPrepend([], ['a'])).toBe(false);
  });

  it('is true when the old first item, a result shown alone, moved under its call on the older page', () => {
    expect(isPrepend(['r', 'b', 'c'], ['a', 'call', 'b', 'c'])).toBe(true);
    expect(isPrepend(['r', 'b', 'c'], ['b', 'c'])).toBe(false);
  });

  it('is false when the list was replaced', () => {
    expect(isPrepend(['b', 'c'], ['x', 'y'])).toBe(false);
  });
});
