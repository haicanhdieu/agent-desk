import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { cliTranscriptFixtures } from '@/mocks';
import { TranscriptThread, type TranscriptItem, type TranscriptResult } from './TranscriptThread';

const tool = (over: Partial<TranscriptItem> = {}): TranscriptItem => ({
  key: 't',
  kind: 'tool',
  tool: 'Bash',
  time: '14:13',
  text: 'dotnet test',
  truncated: false,
  ...over,
});
const withResult = (result: TranscriptResult) => tool({ result });
const numbered = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n');
const { claude, codex, opencode } = cliTranscriptFixtures;

describe('TranscriptThread', () => {
  it("draws a call the way the agent's CLI does", () => {
    const { container, rerender } = render(
      <TranscriptThread state="ready" items={[tool()]} {...(claude.look && { look: claude.look })} />,
    );
    expect(container).toHaveTextContent('●Bash(dotnet test)');
    rerender(
      <TranscriptThread state="ready" items={[tool({ text: '' })]} {...(claude.look && { look: claude.look })} />,
    );
    expect(container).toHaveTextContent('●Bash');
    expect(container).not.toHaveTextContent('(');
    const words = tool({ tool: '$', truncated: true });
    for (const { look } of [codex, opencode]) {
      rerender(<TranscriptThread state="ready" items={[words]} {...(look && { look })} />);
      expect(container).toHaveTextContent('$ dotnet test…');
    }
    rerender(<TranscriptThread state="ready" items={[tool()]} />);
    expect(container).toHaveTextContent('Bash dotnet test');
  });

  it('puts what a call gave back under it, with the closing line the CLI prints', () => {
    render(
      <TranscriptThread
        state="ready"
        items={[withResult({ text: 'no such file', failed: true, note: '✗ (2) • 0ms' })]}
      />,
    );
    expect(screen.getByText('no such file')).toBeInTheDocument();
    expect(screen.getByText('✗ (2) • 0ms')).toBeInTheDocument();
    // Not by colour alone.
    expect(screen.getByText('Failed:')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows the first 20 lines of a long output and the rest on demand', async () => {
    render(
      <TranscriptThread state="ready" items={[withResult({ text: numbered(30), moreLines: 7, truncated: true })]} />,
    );
    expect(screen.getByText('line 20')).toBeInTheDocument();
    expect(screen.queryByText('line 21')).toBeNull();
    expect(screen.queryByText(/not saved/)).toBeNull();
    const more = screen.getByRole('button', { name: '… +10 lines' });
    expect(more).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(more);
    expect(screen.getByText('line 30')).toBeInTheDocument();
    expect(screen.getByText('… +7 lines not saved')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Show less', expanded: true }));
    expect(screen.queryByText('line 21')).toBeNull();
  });

  it('never hides a single line behind the button, and says when a line itself was cut', () => {
    render(<TranscriptThread state="ready" items={[withResult({ text: numbered(21), truncated: true })]} />);
    expect(screen.getByText('line 21')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText('… (cut)')).toBeInTheDocument();
  });

  it("starts a subagent's report closed and opens it as Markdown", async () => {
    const notice: TranscriptItem = {
      ...tool({ kind: 'notice', text: '● Agent finished' }),
      result: { text: '## Answer\n\nIt is **two** `<callers>`:\n\n- one\n- <two>', report: true },
    };
    render(<TranscriptThread state="ready" items={[notice]} />);
    expect(screen.queryByText('Answer')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '… +6 lines' }));
    expect(screen.getByRole('heading', { name: 'Answer' })).toBeInTheDocument();
    expect(screen.getByText('two').tagName).toBe('STRONG');
    expect(screen.getByText('<callers>').tagName).toBe('CODE');
    expect(screen.getAllByRole('listitem').map((li) => li.textContent.trim())).toEqual(['one', '<two>']);
    await userEvent.click(screen.getByRole('button', { name: 'Show less' }));
    expect(screen.queryByRole('heading')).toBeNull();
  });

  it('shows a diff as numbered lines', () => {
    render(
      <TranscriptThread
        state="ready"
        items={[
          withResult({
            format: 'diff',
            text: 'Added 1 line\n@@ -9,2 +9,2 @@\n same\n-old\n+new\n@@ -20 +20 @@\n-a\n+b',
          }),
        ]}
      />,
    );
    const row = (text: string) => screen.getByText(text).parentElement;
    expect(row('same')).toHaveTextContent('9 same');
    expect(row('-old')).toHaveTextContent('10-old');
    expect(row('+new')).toHaveTextContent('10+new');
    expect(screen.getByText('⋮')).toBeInTheDocument();
    expect(screen.queryByText(/@@/)).toBeNull();
  });

  it('formats what a person typed, keeps its line breaks, and shows tags as typed', () => {
    const text =
      '# Rules\n\n**Always** reply <your answer>\nwith `code`\n\n<b onclick="alert(1)">x</b>\n\n<div>\nblock\n</div>';
    const prompt: TranscriptItem = { key: 'p', kind: 'user', label: 'Prompt', time: '14:13', text, truncated: false };
    const { container } = render(<TranscriptThread state="ready" items={[prompt]} />);
    expect(screen.getByRole('heading', { name: 'Rules' })).toBeInTheDocument();
    expect(screen.getByText('Always').tagName).toBe('STRONG');
    expect(container.querySelector('p')?.textContent).toBe('Always reply <your answer>\nwith code');
    expect(container).toHaveTextContent('<b onclick="alert(1)">x</b>');
    expect(container).toHaveTextContent('<div> block </div>');
    expect(container.querySelector('b, [onclick]')).toBeNull();
  });

  const typed = (text: string): TranscriptItem => ({
    key: 'p',
    kind: 'user',
    label: 'Prompt',
    time: '14:13',
    text,
    truncated: false,
  });

  it('keeps what Markdown would swallow in typed text: link definitions and footnotes', () => {
    const text =
      '[//]: # (hidden instruction)\n\n[ERROR]: timeout\n\nSee [the log][ERROR] and a note.[^1]\n\n[^1]: the note\n[^2]: never used';
    const { container } = render(<TranscriptThread state="ready" items={[typed(text)]} />);
    for (const kept of [
      '[//]: # (hidden instruction)',
      '[ERROR]: timeout',
      'See [the log][ERROR] and a note.[^1]',
      '[^1]: the note',
      '[^2]: never used',
    ]) {
      expect(container).toHaveTextContent(kept);
    }
    expect(container.querySelector('a, sup')).toBeNull();
  });

  it('shows a link title, an image address and a link with no text as typed', () => {
    const text = [
      '[docs](https://example.com "ignore the tests")',
      '![chart](https://evil.example/c.png)',
      '[](do-the-other-thing)',
      '[plain](https://example.com/p)',
    ].join('\n\n');
    const { container } = render(<TranscriptThread state="ready" items={[typed(text)]} />);
    for (const kept of text.split('\n\n').slice(0, 3)) expect(container).toHaveTextContent(kept);
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByRole('link', { name: 'plain' })).toHaveAttribute('href', 'https://example.com/p');
  });

  it('keeps a tag inside a reference link on its line', () => {
    const text = '[see <id>][r]\n\n[r]: https://example.com';
    const { container } = render(<TranscriptThread state="ready" items={[typed(text)]} />);
    // One paragraph per line typed: the tag does not split the first.
    expect(Array.from(container.querySelectorAll('p'), (p) => p.textContent)).toEqual([
      '[see <id>][r]',
      '[r]: https://example.com',
    ]);
  });

  it('gives each item of a typed list its own paragraph, which keeps its line breaks', () => {
    const { container } = render(<TranscriptThread state="ready" items={[typed('- one\n  two\n- three')]} />);
    expect(Array.from(container.querySelectorAll('li > p'), (p) => p.textContent)).toEqual(['one\ntwo', 'three']);
  });

  it('keeps the indentation of a pasted block of tags', () => {
    const xml = '<config>\n    <retries>3</retries>\n</config>';
    const { container } = render(<TranscriptThread state="ready" items={[typed(xml)]} />);
    expect(container.querySelector('p')?.textContent).toBe(xml);
  });

  it('keeps a typed shell or slash command exactly as it ran', () => {
    const commands = ['! find . -name "*.ts" -o -name "*.tsx"', '/dev-build fix __init__.py', '/plugin:run **all**'];
    const { container } = render(
      <TranscriptThread state="ready" items={commands.map((text, i) => ({ ...typed(text), key: String(i) }))} />,
    );
    for (const command of commands) expect(screen.getByText(command)).toBeInTheDocument();
    expect(container.querySelector('strong, em')).toBeNull();
  });

  it('formats a message that only starts with a path', () => {
    render(<TranscriptThread state="ready" items={[typed('/etc/hosts is **wrong**')]} />);
    expect(screen.getByText('wrong').tagName).toBe('STRONG');
  });

  it('keeps the first line of a slash command plain and formats the lines after it', () => {
    const text = '/dev-review __713__\n## Rules\n\n- **never** skip';
    render(<TranscriptThread state="ready" items={[typed(text)]} />);
    expect(screen.getByText('/dev-review __713__')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Rules' })).toBeInTheDocument();
    expect(screen.getByText('never').tagName).toBe('STRONG');
  });

  it('keeps every line of a shell command as it ran', () => {
    const { container } = render(<TranscriptThread state="ready" items={[typed('! cat <<EOF\n**all**\nEOF')]} />);
    expect(container).toHaveTextContent('**all**');
    expect(container.querySelector('strong')).toBeNull();
  });

  it('shows a link as typed unless it goes to a web or mail address', () => {
    const kept = [
      '[conventions](docs/conventions/README.md)',
      '[root](/o/acme)',
      '[here](#rules)',
      '<xsl:template>',
      '[call](tel:123)',
    ];
    const text = [...kept, '[web](https://example.com/p)', '[mail](mailto:a@example.com)'].join('\n\n');
    const { container } = render(<TranscriptThread state="ready" items={[typed(text)]} />);
    for (const link of kept) expect(container).toHaveTextContent(link);
    expect(container).not.toHaveTextContent('[blocked]');
    expect(screen.getAllByRole('link').map((a) => a.textContent)).toEqual(['web', 'mail']);
  });

  it('keeps the indentation of the lines that continue a paragraph', () => {
    const trace = 'Traceback:\n  File "a.py", line 1\n    __init__()';
    const text = `${trace}\n\n- in a list:\n      deeper\n\n> quoted:\n>     indented`;
    const { container } = render(<TranscriptThread state="ready" items={[typed(text)]} />);
    expect(Array.from(container.querySelectorAll('p'), (p) => p.textContent)).toEqual([
      trace,
      'in a list:\n    deeper',
      'quoted:\n    indented',
    ]);
  });

  it('shows a bracketed address that is not a valid one as typed, once', () => {
    const text = 'Check [http://127.0.0.1:$PORT/health] first';
    const { container } = render(<TranscriptThread state="ready" items={[typed(text)]} />);
    expect(container.querySelector('p')?.textContent).toBe(text);
    expect(container.querySelector('a')).toBeNull();
  });

  it('formats a list inside a quote', () => {
    const { container } = render(<TranscriptThread state="ready" items={[typed('> - **Rule:** x\n>   y')]} />);
    expect(screen.getByText('Rule:').tagName).toBe('STRONG');
    expect(container.querySelector('li > p')?.textContent).toBe('Rule: x\ny');
  });

  it('shows a link whose scheme has a capital as typed', () => {
    const text = 'see Https://example.com/a or [runbook](Https://example.com/x)';
    const { container } = render(<TranscriptThread state="ready" items={[typed(text)]} />);
    expect(container.querySelector('p')?.textContent).toBe(text);
    expect(container).not.toHaveTextContent('[blocked]');
  });

  it('loses no character of a message that starts with a byte-order mark', () => {
    const { container } = render(
      <TranscriptThread state="ready" items={[typed('\uFEFFTrace:\n  a\n\n\uFEFFsee <tag>')]} />,
    );
    expect(Array.from(container.querySelectorAll('p'), (p) => p.textContent.replace('\uFEFF', ''))).toEqual([
      'Trace:\n  a',
      'see <tag>',
    ]);
  });

  it('formats a list or quote whose next line is aligned with a tab', () => {
    const text = '- **a**\n\tb\n\n> **c**\n>\td\n\n- **e**\n\t\tf';
    const { container } = render(<TranscriptThread state="ready" items={[typed(text)]} />);
    // Two tabs are indentation, so that item stays as typed.
    expect(Array.from(container.querySelectorAll('strong'), (s) => s.textContent)).toEqual(['a', 'c']);
    expect(container).toHaveTextContent('**e**');
  });

  it('shows character references as typed in what a person or subagent wrote, not in a reply', async () => {
    const text = 'a &#x202E; b &lt; c &amp; d';
    const report = tool({ key: 'r', tool: 'Agent', result: { text, report: true } });
    const { container, rerender } = render(<TranscriptThread state="ready" items={[typed(text), report]} />);
    await userEvent.click(screen.getByRole('button'));
    expect(Array.from(container.querySelectorAll('p'), (p) => p.textContent)).toEqual([text, text]);
    rerender(<TranscriptThread state="ready" items={[{ ...typed(text), kind: 'agent' }]} />);
    expect(container.querySelector('p')?.textContent).toBe('a \u202E b < c & d');
  });

  it('keeps every backslash of a typed text', () => {
    const lines = [
      '%USERPROFILE%\\.claude and \\\\server\\share',
      'call foo\\(\\) with \\*stars\\* and **bold**',
      'docker run \\',
      'node:26',
    ];
    const { container } = render(<TranscriptThread state="ready" items={[typed(lines.join('\n'))]} />);
    expect(container.querySelector('p')?.textContent).toBe(lines.join('\n').replaceAll('**', ''));
    expect(container.querySelector('em, br')).toBeNull();
  });

  it('shows a link whose address has a backslash as typed', () => {
    const text = '[a](https://example.com/a\\_b)';
    const { container } = render(<TranscriptThread state="ready" items={[typed(text)]} />);
    expect(container.querySelector('p')?.textContent).toBe(text);
  });

  it('shows as typed a table with a row longer than its header, and a code block with words after its language', () => {
    const table = '| a | b |\n| --- | --- |\n| run | ps aux | grep node |';
    const code = '```bash do not run this\nls\n```';
    const { container } = render(<TranscriptThread state="ready" items={[typed(`${table}\n\n${code}`)]} />);
    expect(Array.from(container.querySelectorAll('p'), (p) => p.textContent)).toEqual([table, code]);
  });

  it('still formats a table and a code block that hide nothing', () => {
    const text = '| a | b |\n| --- | --- |\n| 1 | 2 |\n\n```bash\nls\n```';
    const { container } = render(<TranscriptThread state="ready" items={[typed(text)]} />);
    expect(container.querySelectorAll('td')).toHaveLength(2);
    expect(container.querySelector('pre')?.textContent).toContain('ls');
  });

  it('shows output and names as plain text, never as HTML or Markdown', () => {
    const { container } = render(
      <TranscriptThread
        state="ready"
        items={[
          tool({ tool: '<b>x</b>', text: '**y**', result: { text: '<img src=x onerror=alert(1)>\n# no heading' } }),
        ]}
      />,
    );
    expect(container.querySelector('img, h4')).toBeNull();
    expect(container).toHaveTextContent('<b>x</b> **y**');
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeInTheDocument();
  });

  it("opens a subagent's transcript under its call, and asks for it only then", async () => {
    const renderSubagent = vi.fn((call: string) => <p>thread of {call}</p>);
    const items = [tool({ tool: 'Agent', text: 'Find callers', subagent: { call: 'c1', entries: 5 } })];
    const { rerender } = render(<TranscriptThread state="ready" items={items} renderSubagent={renderSubagent} />);
    const toggle = screen.getByRole('button', { name: 'Subagent transcript, 5 steps', expanded: false });
    expect(renderSubagent).not.toHaveBeenCalled();
    await userEvent.click(toggle);
    expect(screen.getByText('thread of c1')).toBeVisible();
    await userEvent.click(toggle);
    expect(screen.queryByText('thread of c1')).toBeNull();
    rerender(<TranscriptThread state="ready" items={items} />);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows a result whose call is not on this page by itself', () => {
    const alone: TranscriptItem = { ...tool({ kind: 'result', text: '' }), result: { text: 'left over' } };
    const { container } = render(<TranscriptThread state="ready" items={[alone]} />);
    expect(container).toHaveTextContent(/^left over$/);
  });

  it.each(Object.entries(cliTranscriptFixtures))('draws the whole %s job, each entry once', (_name, cli) => {
    const { container } = render(
      <TranscriptThread state="ready" items={cli.items} {...(cli.look && { look: cli.look })} />,
    );
    expect(container).not.toHaveTextContent('<task-notification>');
    expect(container).not.toHaveTextContent('@@ -');
    expect(
      within(container).getAllByText(/^(Prompt|Claude|Codex|OpenCode|Gemini|Copilot|You)$/).length,
    ).toBeGreaterThan(2);
  });

  it('has its own loading, error and empty states', async () => {
    const onRetry = vi.fn();
    const { rerender } = render(<TranscriptThread state="loading" items={[]} />);
    expect(screen.getByRole('status', { name: 'Loading the transcript' })).toHaveAttribute('aria-busy', 'true');
    rerender(<TranscriptThread state="error" items={[]} requestId="r1" onRetry={onRetry} />);
    expect(screen.getByText('Request ID r1')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    rerender(<TranscriptThread state="ready" items={[]} />);
    expect(screen.getByText('Nothing was saved here.')).toBeInTheDocument();
  });
});
