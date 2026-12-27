import type { AgentTranscriptStyle } from '@agentdesk/contracts';
import { useId, useMemo, useState, type ComponentProps, type ReactNode } from 'react';
import { defaultRemarkPlugins, Streamdown, type ExtraProps } from 'streamdown';
import { Banner, Button, Skeleton } from '@/ds';
import { parseDiff, type DiffLine } from './transcriptDiff';
import styles from './Transcript.module.css';

/** What a tool call gave back. */
export interface TranscriptResult {
  text: string;
  failed?: boolean;
  /** `diff`: hunks shown as numbered lines. */
  format?: 'diff';
  /** Lines of the output that were not saved. */
  moreLines?: number;
  /** The text was cut inside a line. */
  truncated?: boolean;
  /** The line the CLI prints after the output, such as the exit code. */
  note?: string;
  /** What a subagent wrote, not a tool's output: starts closed whatever its length and opens as Markdown. */
  report?: boolean;
}

export interface TranscriptItem {
  key: string;
  kind: 'user' | 'agent' | 'tool' | 'result' | 'notice';
  /** user: 'Prompt' or 'You'; agent: the agent's name. Read out, not shown: the marks tell them apart. */
  label?: string;
  /** Local "14:13". */
  time: string;
  /** Tool name; kind 'tool' only. */
  tool?: string;
  /** Text (already stripped of control and bidi characters by the caller); what a person or the agent wrote is rendered as Markdown. */
  text: string;
  truncated: boolean;
  /** Shown under the entry; the whole entry for kind 'result' (its call is not on this page). */
  result?: TranscriptResult;
  /** The subagent this call started: the id its own transcript is asked for with, and how many entries it has. */
  subagent?: { call: string; entries: number };
}

export interface TranscriptThreadProps {
  state: 'loading' | 'error' | 'ready';
  items: TranscriptItem[];
  /** How the run agent's CLI draws a conversation; a neutral style when absent. */
  look?: AgentTranscriptStyle;
  /** The transcript of the subagent a call started, asked for when it is opened. */
  renderSubagent?(call: string): ReactNode;
  /** The failed request's id (error state). */
  requestId?: string;
  onRetry?(): void;
  /** Older entries exist: shows "Show earlier messages". */
  hasEarlier?: boolean;
  loadingEarlier?: boolean;
  onShowEarlier?(): void;
}

const NEUTRAL: AgentTranscriptStyle = {
  userMark: '>',
  agentMark: '',
  toolMark: '',
  resultMark: '',
  toolLabel: 'words',
  layout: 'lines',
};

/** Lines of a result shown before "… +N lines". */
const RESULT_LINES = 20;

type Anchor = ComponentProps<'a'>;
type Image = ComponentProps<'img'>;

// The page title is the h1 and the tabs sit below it, so Markdown headings sit three levels down (h1 -> h4 ... capped at h6).
const HEADING_TAGS = { 1: 'h4', 2: 'h5', 3: 'h6', 4: 'h6', 5: 'h6', 6: 'h6' } as const;

function heading(level: keyof typeof HEADING_TAGS) {
  const Tag = HEADING_TAGS[level];
  return function Heading({ children }: ComponentProps<'h1'> & ExtraProps) {
    return <Tag>{children}</Tag>;
  };
}

function Link({ href, children }: Anchor & ExtraProps) {
  if (!href) return <span>{children}</span>;
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

// Images are never fetched: show the alt text, or the URL when there is none.
function ImageAsText({ alt, src }: Image & ExtraProps) {
  const label = alt?.trim() ? alt : typeof src === 'string' ? src : '';
  return <span>{label}</span>;
}

// Streamdown draws bold as a <span> styled by a Tailwind class this app does not ship: use the real element.
function Strong({ children }: ComponentProps<'strong'> & ExtraProps) {
  return <strong>{children}</strong>;
}

// Module constant: Streamdown's memo compares linkSafety by reference, so an inline object re-parses every entry on each render.
const LINK_SAFETY = { enabled: false };

const markdownComponents = {
  h1: heading(1),
  h2: heading(2),
  h3: heading(3),
  h4: heading(4),
  h5: heading(5),
  h6: heading(6),
  a: Link,
  img: ImageAsText,
  strong: Strong,
};

// Streamdown's own item drops the paragraph around a lone line, and the line breaks in it with it.
function TypedItem({ children, className }: ComponentProps<'li'> & ExtraProps) {
  return <li className={className}>{children}</li>;
}

const typedComponents = { ...markdownComponents, li: TypedItem };

interface MarkdownNode {
  type: string;
  value?: string;
  title?: string | null;
  spread?: boolean;
  data?: { hName: string; hChildren: { type: 'text'; value: string }[] };
  url?: string;
  meta?: string | null;
  position?: { start: { offset?: number; column?: number }; end: { offset?: number } };
  children?: MarkdownNode[];
}

const INLINE_PARENTS = new Set([
  'paragraph',
  'heading',
  'emphasis',
  'strong',
  'delete',
  'link',
  'linkReference',
  'tableCell',
]);
// With the definitions shown as text, what refers to them stays as typed too. An image shows its address and title.
const AS_TYPED = new Set(['html', 'definition', 'footnoteDefinition', 'footnoteReference', 'image']);

// Not a text node: turning those into HTML trims the spaces around each line break, and with them the indentation.
const asIs = (value: string): MarkdownNode => ({
  type: 'asTyped',
  data: { hName: 'span', hChildren: [{ type: 'text', value }] },
});

// Streamdown blocks or drops any other address, such as a relative one or one starting `Https:`, and `<ns:tag>`
// reads as one.
const WEB_ADDRESS = /^(?:https?:\/\/|mailto:)/;

/** Cells past the header's last column are left out of the page. */
const hasLongRow = ({ children: [head, ...rows] = [] }: MarkdownNode) =>
  rows.some((row) => (row.children?.length ?? 0) > (head?.children?.length ?? 0));

/** Markdown that would not show what was typed: it renders as nothing, or keeps an address or a title out of sight. */
const hidesText = (node: MarkdownNode) =>
  AS_TYPED.has(node.type) ||
  (node.type === 'code' && Boolean(node.meta)) ||
  (node.type === 'table' && hasLongRow(node)) ||
  (node.type === 'link' &&
    (Boolean(node.title) ||
      !node.children?.length ||
      !WEB_ADDRESS.test(node.url ?? '') ||
      node.url?.includes('\\') ||
      !URL.canParse(node.url ?? '')));

/** A paragraph as typed, when a line continuing it is indented: the parser drops that indentation. */
function indentedSource(node: MarkdownNode, source: string): string | undefined {
  const { start, end } = node.position ?? { start: {}, end: {} };
  const [first = '', ...rest] = source.slice(start.offset, end.offset).split('\n');
  // Neither the quote marks before a line nor what stands up to the paragraph's own column is indentation.
  const column = (start.column ?? 1) - 1;
  const lines = rest.map((line) => {
    const quoted = line.replace(/^(?: {0,3}>)+ ?/, '');
    const margin = Math.max(0, column - (line.length - quoted.length));
    // One tab typed to line up under a list or quote mark is the whole margin, however far its stop reaches.
    return quoted.replace(new RegExp(margin ? `^(?:\t| {0,${margin}})` : '^'), '');
  });
  return lines.some((line) => /^[ \t]/.test(line)) ? [first, ...lines].join('\n') : undefined;
}

function keepTyped(node: MarkdownNode, source: string) {
  const indented = node.type === 'paragraph' ? indentedSource(node, source) : undefined;
  if (indented !== undefined) {
    node.children = [asIs(indented)];
    return;
  }
  // A spread list wraps each item's text in a paragraph, which keeps its line breaks.
  if (node.type === 'list' || node.type === 'listItem') node.spread = true;
  node.children = node.children?.map((child) => {
    if (!hidesText(child)) {
      keepTyped(child, source);
      return child;
    }
    const { start, end } = child.position ?? { start: {}, end: {} };
    // An address found inside brackets has no position: its own text is what was typed.
    const typed = start.offset === undefined ? child.children?.map((c) => c.value).join('') : undefined;
    const value = child.type === 'html' ? child.value : typed;
    const text = asIs(value ?? source.slice(start.offset, end.offset));
    return INLINE_PARENTS.has(node.type) ? text : { type: 'paragraph', children: [text] };
  });
}

/** The parser opened the text node the escaped character goes to. */
function keepBackslash(this: { stack: MarkdownNode[] }) {
  const text = this.stack.at(-1);
  if (text) text.value = `${text.value ?? ''}\\`;
}

/** Typed text stays readable: a prompt says `<your answer>` or `[ERROR]: timeout`, and the page would drop it. */
function literalText(this: { data(): object }) {
  const data = this.data();
  // Reflect: the fields are remark-parse's, whose types this app does not depend on.
  const extend = (field: string, extension: object) => {
    const known: unknown = Reflect.get(data, field);
    Reflect.set(data, field, [...(Array.isArray(known) ? (known as unknown[]) : []), extension]);
  };
  // `&#x202E;` and `&lt;` stay as typed: decoded, one could reorder or change what was written. So does a `\` ending a line.
  extend('micromarkExtensions', { disable: { null: ['characterReference', 'hardBreakEscape'] } });
  // A `\*` still is no Markdown, but its backslash shows: it may be part of a path or a command.
  extend('fromMarkdownExtensions', { enter: { escapeMarker: keepBackslash } });
  // The parser counts positions from after a leading byte-order mark.
  return (tree: MarkdownNode, file: { toString(): string }) => keepTyped(tree, String(file).replace(/^\uFEFF/, ''));
}
// Module constant, like LINK_SAFETY.
const LITERAL_PLUGINS = [...Object.values(defaultRemarkPlugins), literalText];

/** A shell (`! ls`) or slash (`/name args`) command as the runner writes it. */
const COMMAND = /^(?:! |\/[\w:.-]+(?:\s|$))/;

/**
 * Untrusted text as Markdown. Streamdown sanitizes raw HTML (script, handlers and javascript: links are never rendered);
 * images are never fetched, links open in a new tab. `literal` keeps what was typed in sight: tags, link definitions,
 * footnotes, titles, image addresses, character references, backslashes, long table rows and what follows a code
 * block's language.
 */
function Markdown({ text, literal = false }: { text: string; literal?: boolean }) {
  return (
    <Streamdown
      mode="static"
      parseIncompleteMarkdown={false}
      controls={false}
      linkSafety={LINK_SAFETY}
      components={literal ? typedComponents : markdownComponents}
      {...(literal && { remarkPlugins: LITERAL_PLUGINS, className: styles.typed })}
    >
      {text}
    </Streamdown>
  );
}

/** What a person typed. A command is shown as it ran: a shell command whole, a slash command in its first line. */
function Typed({ text }: { text: string }) {
  if (!COMMAND.test(text)) return <Markdown text={text} literal />;
  const end = text.startsWith('/') ? text.indexOf('\n') : -1;
  if (end < 0) return <span className={styles.command}>{text}</span>;
  return (
    <>
      <span className={styles.command}>{text.slice(0, end)}</span>
      <Markdown text={text.slice(end + 1)} literal />
    </>
  );
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** A mark the CLI prints before a line; decoration, so it is not read out. */
function Mark({ mark, tone }: { mark: string; tone?: string | undefined }) {
  if (mark === '') return null;
  return (
    <span className={tone ? `${styles.mark} ${tone}` : styles.mark} aria-hidden="true">
      {mark}
    </span>
  );
}

function DiffRows({ lines, width }: { lines: DiffLine[]; width: number }) {
  return lines.map((line, i) => {
    if (line.kind === 'text') return <div key={i}>{line.text === '' ? '\u00a0' : line.text}</div>;
    if (line.kind === 'gap') return <div key={i}>⋮</div>;
    const sign = line.kind === 'added' ? '+' : line.kind === 'removed' ? '-' : ' ';
    return (
      <div key={i} className={`${styles.diffLine} ${styles[line.kind] ?? ''}`}>
        <span className={styles.lineNumber}>{String(line.number).padStart(width)}</span>
        <span>
          {sign}
          {line.text}
        </span>
      </div>
    );
  });
}

/** What a call gave back: the first lines, and the rest behind "… +N lines". */
function Result({ result }: { result: TranscriptResult }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const { text, format } = result;
  const lines = useMemo<DiffLine[]>(
    () =>
      format === 'diff'
        ? parseDiff(text)
        : text === ''
          ? []
          : text.split('\n').map((line) => ({ kind: 'text', text: line })),
    [text, format],
  );
  const width = useMemo(() => String(Math.max(0, ...lines.map((l) => ('number' in l ? l.number : 0)))).length, [lines]);
  // One line more than the limit is shown: the button would take its place.
  const fits = result.report ? lines.length === 0 : lines.length <= RESULT_LINES + 1;
  const shown = fits || open ? lines : lines.slice(0, result.report ? 0 : RESULT_LINES);
  const hidden = lines.length - shown.length;
  return (
    <div className={result.failed ? `${styles.output} ${styles.failed}` : styles.output}>
      {result.failed && <span className="sr-only">Failed: </span>}
      {result.report ? (
        <div id={id} className={`${styles.report} ${styles.text}`}>
          {open && <Markdown text={text} literal />}
        </div>
      ) : (
        <div id={id} className={styles.outputText}>
          <DiffRows lines={shown} width={width} />
        </div>
      )}
      {!fits && (
        <button
          type="button"
          className={styles.fold}
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen((o) => !o)}
        >
          {open ? 'Show less' : `… +${count(hidden, 'line')}`}
        </button>
      )}
      {hidden === 0 && result.moreLines !== undefined && (
        <div className={styles.cut}>… +{count(result.moreLines, 'line')} not saved</div>
      )}
      {hidden === 0 && result.moreLines === undefined && result.truncated && <div className={styles.cut}>… (cut)</div>}
      {result.note !== undefined && <div className={styles.note}>{result.note}</div>}
    </div>
  );
}

function Subagent({
  subagent,
  render,
}: {
  subagent: NonNullable<TranscriptItem['subagent']>;
  render(call: string): ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className={styles.subagent}>
      <button
        type="button"
        className={styles.fold}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((o) => !o)}
      >
        <span aria-hidden="true">{open ? '▾' : '▸'}</span> Subagent transcript, {count(subagent.entries, 'step')}
      </button>
      <div id={id} className={styles.nested} hidden={!open}>
        {open && render(subagent.call)}
      </div>
    </div>
  );
}

function ToolLabel({ item, style }: { item: TranscriptItem; style: AgentTranscriptStyle }) {
  const text = item.truncated ? `${item.text}…` : item.text;
  if (style.toolLabel === 'call') {
    return (
      <>
        <b>{item.tool}</b>
        {text !== '' && <>({text})</>}
      </>
    );
  }
  return (
    <>
      <b>{item.tool}</b>
      {text !== '' && <> {text}</>}
    </>
  );
}

function Entry({
  item,
  style,
  renderSubagent,
}: {
  item: TranscriptItem;
  style: AgentTranscriptStyle;
  renderSubagent: TranscriptThreadProps['renderSubagent'];
}) {
  const panels = style.layout === 'panels';
  const panel = panels ? styles.panel : undefined;
  const { result } = item;
  const cut = item.truncated && <span className={styles.cut}>… (cut)</span>;
  const under = result && (
    <div className={styles.row}>
      <Mark mark={style.resultMark} />
      <Result result={result} />
    </div>
  );

  if (item.kind === 'user') {
    return (
      <div data-entry="user" className={`${styles.entry} ${styles.user} ${panel ?? ''}`}>
        <Mark mark={style.userMark} />
        <div className={`${styles.body} ${styles.text}`}>
          <span className="sr-only">{item.label} </span>
          <Typed text={item.text} />
          {cut}
        </div>
        <span className={styles.time}>{item.time}</span>
      </div>
    );
  }
  if (item.kind === 'agent') {
    return (
      <div data-entry="agent" className={styles.entry}>
        <Mark mark={style.agentMark} />
        <div className={`${styles.body} ${styles.text}`}>
          <span className="sr-only">{item.label} </span>
          <Markdown text={item.text} />
          {cut}
        </div>
        <span className={styles.time}>{item.time}</span>
      </div>
    );
  }
  if (item.kind === 'notice') {
    return (
      <div data-entry="notice" className={styles.block}>
        <div className={styles.notice}>{item.text}</div>
        {under}
      </div>
    );
  }
  if (item.kind === 'result') {
    return (
      <div data-entry="result" className={`${styles.block} ${panel ?? ''}`}>
        {under}
      </div>
    );
  }
  const subagent = item.subagent && renderSubagent && <Subagent subagent={item.subagent} render={renderSubagent} />;
  return (
    // A panel holds output: a call without any is one line, as in the CLI.
    <div data-entry="tool" className={`${styles.block} ${(result && panel) ?? ''}`}>
      <div className={styles.row}>
        <Mark mark={style.toolMark} tone={result && (result.failed ? styles.markFailed : styles.markDone)} />
        <div className={`${styles.body} ${styles.tool}`}>
          <ToolLabel item={item} style={style} />
        </div>
      </div>
      {under}
      {subagent}
    </div>
  );
}

/** One conversation of a run, the main one or a subagent's, drawn the way the agent's CLI prints it. */
export function TranscriptThread({
  state,
  items,
  look = NEUTRAL,
  renderSubagent,
  requestId,
  onRetry,
  hasEarlier,
  loadingEarlier,
  onShowEarlier,
}: TranscriptThreadProps) {
  if (state === 'loading') {
    return (
      <div role="status" aria-busy="true" aria-label="Loading the transcript">
        <Skeleton variant="text" lines={3} width="60%" />
      </div>
    );
  }
  if (state === 'error') {
    return (
      <Banner
        tone="err"
        title="Couldn't load the transcript"
        actions={
          <Button size="sm" icon="refresh" onClick={onRetry}>
            Retry
          </Button>
        }
      >
        {requestId && <span className={styles.requestId}>Request ID {requestId}</span>}
      </Banner>
    );
  }
  if (items.length === 0) return <div className={styles.notice}>Nothing was saved here.</div>;
  return (
    <div className={look.layout === 'panels' ? `${styles.thread} ${styles.panels}` : styles.thread}>
      {hasEarlier && (
        <Button
          variant="ghost"
          size="sm"
          icon="chevron-up"
          className={styles.more}
          disabled={loadingEarlier}
          onClick={onShowEarlier}
        >
          Show earlier messages
        </Button>
      )}
      {items.map((item) => (
        <Entry key={item.key} item={item} style={look} renderSubagent={renderSubagent} />
      ))}
    </div>
  );
}
