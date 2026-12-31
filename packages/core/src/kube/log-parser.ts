import {
  ACTIVITY_CAPS,
  ActivityWireLine,
  AgentState,
  AgentStateSource,
  TRANSCRIPT_WIRE_MAX_BASE64,
  TranscriptWireEntry,
  USAGE_WIRE_MAX_BASE64,
  UsageWireEntry,
  toAgentNoteWire,
} from '@agentdesk/contracts';

/** Why the runner's session ended (the runner prints it in its end line). Mirrored in worker workflow code. */
export const END_REASONS = ['stop_request', 'agent_exit', 'session_gone', 'signal'] as const;
export type EndReason = (typeof END_REASONS)[number];

export type LogLineKind =
  | 'session_started'
  | 'session_ended'
  | 'agent_state'
  | 'scrollback_begin'
  | 'scrollback_end'
  | 'checkout'
  | 'plugins_begin'
  | 'plugin_installed'
  | 'plugin_skipped'
  | 'plugin_failed'
  | 'plugins_end'
  | 'setup_begin'
  | 'setup_skipped'
  | 'setup_passed'
  | 'setup_failed'
  | 'setup_timed_out'
  | 'setup_output'
  | 'plugin_output'
  | 'transcript'
  | 'usage'
  | 'pushed_branches'
  | 'posted_comments'
  | 'change_requests'
  | 'created_change_requests'
  | 'activity'
  | 'activity-dropped'
  | 'text';

export interface ParsedLogLine {
  kind: LogLineKind;
  text: string;
  pluginId?: string;
  exitCode?: number;
  sha?: string;
  end?: { reason: EndReason; code: number };
  /** Only for kind `transcript`; `text` is then empty so the encoded body is never stored or logged by accident. */
  transcript?: TranscriptWireEntry;
  /** Only for kind `usage`; `text` is then empty, like `transcript`. */
  usage?: UsageWireEntry;
  /** Only for kind `pushed_branches` (ADR-0108); `text` is then empty. Plain ref names, at most 20. */
  pushedBranches?: string[];
  /** Only for kind `posted_comments`; `text` is then empty. Ids of comments the run posted; empty when the line is bad. */
  postedCommentIds?: string[];
  /** Only for kind `posted_comments`: SHA-256 hex digests of the command words of a call that posted several comments; absent for the plain id array. */
  postedCommandDigests?: string[];
  /** Only for kind `change_requests`; `text` is then empty. Untrusted links and refs, 1 to 5; empty when the line is bad. */
  changeRequestRefs?: string[];
  createdChangeRequestLinks?: string[];
  /** Only for kind `activity`; `text` is then empty. A bad, oversized or schema-invalid line is `activity-dropped`. */
  line?: ActivityWireLine;
  agent?: { state: AgentState; source?: AgentStateSource; waitingOn?: 'background'; note?: string };
}

/** The runner's stdout protocol. A marker must be the whole line (surrounding whitespace ignored). */
const MARKERS: Record<string, Exclude<LogLineKind, 'text'>> = {
  'agentdesk: session started': 'session_started',
  'agentdesk: final scrollback begin': 'scrollback_begin',
  'agentdesk: final scrollback end': 'scrollback_end',
  'agentdesk: plugins begin': 'plugins_begin',
  'agentdesk: plugins end': 'plugins_end',
  'agentdesk: setup begin': 'setup_begin',
  'agentdesk: setup skipped (no script)': 'setup_skipped',
  'agentdesk: setup passed': 'setup_passed',
  'agentdesk: setup timed out': 'setup_timed_out',
};

/** `<plugin>@<store>`, each part a slug (same rule as the runner). Anchored, so repo text cannot smuggle extras. */
const ID = '[a-z0-9][a-z0-9._-]{0,63}@[a-z0-9][a-z0-9._-]{0,63}';
const CHECKOUT = /^agentdesk: checkout ([0-9a-f]{40})$/;
/** A package plugin's spec (`name`, `@scope/name`, each with an optional `@version`): no `:`, so never a URL. */
const PACKAGE_ID = '(?=[^ ]{1,129}$)(?:@[A-Za-z0-9._~-]+/)?[A-Za-z0-9_~][A-Za-z0-9._~-]*(?:@[A-Za-z0-9._?-]+)?';
const PLUGIN_INSTALLED = new RegExp(`^agentdesk: plugin installed (${PACKAGE_ID})$`);
/** Wider than ID: the runner reports an id it refused, with `?` for each character it replaced. */
const PLUGIN_FAILED = new RegExp(`^agentdesk: plugin failed ([A-Za-z0-9._@?-]{1,129}|${PACKAGE_ID})$`);
const PLUGIN_SKIPPED = new RegExp(`^agentdesk: plugin skipped (${ID}) \\(store not approved\\)$`);
const SETUP_FAILED = /^agentdesk: setup failed exit=(\d{1,3})$/;

/** Anchored and exact: the log is sandbox output, so any other reason or extra text stays an ordinary line. */
const SESSION_ENDED = new RegExp(`^agentdesk: session ended reason=(${END_REASONS.join('|')}) code=(\\d{1,3})$`);

const STATE_WORKING = /^agentdesk: state working$/;
const STATE_WAITING = /^agentdesk: state waiting background$/;
const STATE_DECIDED =
  /^agentdesk: state (needs_input|done) (declared|question|approval|undeclared|error|startup) ([A-Za-z0-9+/]{1,5400}={0,2}|-)$/;

const TRANSCRIPT = /^agentdesk: transcript ([A-Za-z0-9+/]+={0,2})$/;

const USAGE = /^agentdesk: usage ([A-Za-z0-9+/]+={0,2})$/;

/** Anything after the prefix is claimed by the activity protocol, so a bad payload is dropped, never shown as text. */
const ACTIVITY = /^agentdesk: activity (.*)$/;
const ACTIVITY_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

const PUSHED = /^agentdesk: pushed ([A-Za-z0-9+/]+={0,2})$/;
const PUSHED_MAX_BRANCHES = 20;
const PUSHED_MAX_BASE64 = 8000;
/** A plain ref name: nothing a shell, a URL or a template would treat specially. */
const BRANCH_NAME = /^[A-Za-z0-9._/-]{1,200}$/;

const POSTED = /^agentdesk: posted (.*)$/;
const POSTED_MAX_LINE = 4096;
const POSTED_MAX_IDS = 20;
const POSTED_MAX_COMMANDS = 16;
const COMMAND_DIGEST = /^[0-9a-f]{64}$/;
const POSTED_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** A printable id with no whitespace; ids are only ever compared and stored, never interpolated. */
const COMMENT_ID = /^[\x21-\x7e]{1,64}$/;

const CHANGE_REQUEST = /^agentdesk: change-request (.*)$/;
const CREATED_CHANGE_REQUEST = /^agentdesk: change-request-created (.*)$/;
const CHANGE_REQUEST_MAX_VALUES = 5;
const CHANGE_REQUEST_MAX_CHARS = 500;
/** Room for 5 strings of 500 characters, each character at its longest in JSON (6 bytes), as base64. */
const CHANGE_REQUEST_MAX_BASE64 = 20_100;

export function parseLogLine(line: string): ParsedLogLine {
  if (line.startsWith('setup| ')) return { kind: 'setup_output', text: line.slice('setup| '.length) };
  if (line.startsWith('plugin| ')) return { kind: 'plugin_output', text: line.slice('plugin| '.length) };
  const trimmed = line.trim();
  const kind = Object.hasOwn(MARKERS, trimmed) ? MARKERS[trimmed] : undefined;
  if (kind) return { kind, text: trimmed };
  const agent = parseAgentState(trimmed);
  if (agent) return { kind: 'agent_state', text: trimmed, agent };
  const transcript = parseTranscript(trimmed);
  if (transcript) return { kind: 'transcript', text: '', transcript };
  const usage = parseUsage(trimmed);
  if (usage) return { kind: 'usage', text: '', usage };
  const pushedBranches = parsePushed(trimmed);
  if (pushedBranches) return { kind: 'pushed_branches', text: '', pushedBranches };
  if (POSTED.test(trimmed)) {
    const posted = parsePosted(trimmed);
    return {
      kind: 'posted_comments',
      text: '',
      postedCommentIds: posted.ids,
      ...(posted.commands ? { postedCommandDigests: posted.commands } : {}),
    };
  }
  const changeRequest = CHANGE_REQUEST.exec(trimmed)?.[1];
  if (changeRequest !== undefined) {
    return { kind: 'change_requests', text: '', changeRequestRefs: parseChangeRequest(changeRequest) };
  }
  const createdBody = CREATED_CHANGE_REQUEST.exec(trimmed)?.[1];
  if (createdBody !== undefined) {
    return { kind: 'created_change_requests', text: '', createdChangeRequestLinks: parseChangeRequest(createdBody) };
  }
  const activityBody = ACTIVITY.exec(trimmed)?.[1];
  if (activityBody !== undefined) {
    const activity = parseActivity(activityBody);
    return activity ? { kind: 'activity', text: '', line: activity } : { kind: 'activity-dropped', text: '' };
  }
  const checkout = CHECKOUT.exec(trimmed);
  if (checkout?.[1]) return { kind: 'checkout', text: trimmed, sha: checkout[1] };
  const installed = PLUGIN_INSTALLED.exec(trimmed);
  if (installed) return { kind: 'plugin_installed', text: trimmed, pluginId: installed[1] };
  const refused = PLUGIN_FAILED.exec(trimmed);
  if (refused) return { kind: 'plugin_failed', text: trimmed, pluginId: refused[1] };
  const skipped = PLUGIN_SKIPPED.exec(trimmed);
  if (skipped) return { kind: 'plugin_skipped', text: trimmed, pluginId: skipped[1] };
  const failed = SETUP_FAILED.exec(trimmed);
  if (failed?.[1]) return { kind: 'setup_failed', text: trimmed, exitCode: Number.parseInt(failed[1], 10) };
  const ended = SESSION_ENDED.exec(trimmed);
  if (ended?.[1] && ended[2]) {
    const reason = ended[1] as EndReason; // the regex admits only the four reasons
    return { kind: 'session_ended', text: trimmed, end: { reason, code: Number.parseInt(ended[2], 10) } };
  }
  return { kind: 'text', text: line };
}

/** The base64 body must be short enough, whole, and decode to JSON that passes the contract; else it is plain text. */
function parseTranscript(trimmed: string): TranscriptWireEntry | undefined {
  const body = TRANSCRIPT.exec(trimmed)?.[1];
  if (body === undefined || body.length > TRANSCRIPT_WIRE_MAX_BASE64 || body.length % 4 !== 0) return undefined;
  try {
    const parsed = TranscriptWireEntry.safeParse(JSON.parse(Buffer.from(body, 'base64').toString('utf8')));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** The base64 body must be within the wire cap, whole, and decode to JSON that passes the contract; else plain text. */
function parseActivity(body: string): ActivityWireLine | undefined {
  if (body.length > ACTIVITY_CAPS.wireChars || body.length % 4 !== 0 || !ACTIVITY_BASE64.test(body)) return undefined;
  try {
    const parsed = ActivityWireLine.safeParse(JSON.parse(Buffer.from(body, 'base64').toString('utf8')));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** A JSON array of at most 20 plain branch names; anything else is plain text (sandbox output is untrusted). */
function parsePushed(trimmed: string): string[] | undefined {
  const body = PUSHED.exec(trimmed)?.[1];
  if (body === undefined || body.length > PUSHED_MAX_BASE64 || body.length % 4 !== 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(body, 'base64').toString('utf8'));
    if (!Array.isArray(parsed) || parsed.length > PUSHED_MAX_BRANCHES) return undefined;
    const names: string[] = [];
    for (const item of parsed) {
      if (typeof item !== 'string' || !BRANCH_NAME.test(item)) return undefined;
      names.push(item);
    }
    return names;
  } catch {
    return undefined;
  }
}

/**
 * The runner's claim of posted comment ids: the plain array (one id) or `{ ids, commands }` (2 to 20 ids and 1 to 16
 * command digests). A prefix match is claimed: a bad line yields no ids, never plain text.
 */
function parsePosted(trimmed: string): { ids: string[]; commands?: string[] } {
  const none = { ids: [] };
  const body = POSTED.exec(trimmed)?.[1];
  if (body === undefined || trimmed.length > POSTED_MAX_LINE || body.length % 4 !== 0 || !POSTED_BASE64.test(body)) {
    return none;
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.from(body, 'base64').toString('utf8'));
    if (Array.isArray(parsed)) {
      const ids = commentIds(parsed, 1);
      return ids ? { ids } : none;
    }
    if (typeof parsed !== 'object' || parsed === null) return none;
    const keys = Object.keys(parsed);
    if (keys.length !== 2 || !keys.includes('ids') || !keys.includes('commands')) return none;
    const ids = commentIds(Reflect.get(parsed, 'ids'), 2);
    const commands: unknown = Reflect.get(parsed, 'commands');
    if (!ids || !Array.isArray(commands) || commands.length < 1 || commands.length > POSTED_MAX_COMMANDS) return none;
    const digests: string[] = [];
    for (const c of commands) {
      if (typeof c !== 'string' || !COMMAND_DIGEST.test(c)) return none;
      digests.push(c);
    }
    return { ids, commands: digests };
  } catch {
    return none;
  }
}

function commentIds(value: unknown, min: number): string[] | undefined {
  if (!Array.isArray(value) || value.length < min || value.length > POSTED_MAX_IDS) return undefined;
  const ids: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !COMMENT_ID.test(item)) return undefined;
    ids.push(item);
  }
  return ids;
}

/**
 * The links and refs of the change requests a command created or edited. A prefix match is claimed: a bad line yields
 * none, never plain text. The host takes a value only after the code plugin accepts it for the run's repository.
 */
function parseChangeRequest(body: string): string[] {
  if (body.length > CHANGE_REQUEST_MAX_BASE64 || body.length % 4 !== 0 || !POSTED_BASE64.test(body)) return [];
  try {
    const parsed: unknown = JSON.parse(Buffer.from(body, 'base64').toString('utf8'));
    if (!Array.isArray(parsed) || parsed.length > CHANGE_REQUEST_MAX_VALUES) return [];
    const values: string[] = [];
    for (const item of parsed) {
      if (typeof item !== 'string' || item.length < 1 || item.length > CHANGE_REQUEST_MAX_CHARS) return [];
      values.push(item);
    }
    return values;
  } catch {
    return [];
  }
}

/** The runner's launch line with a custom address. Anchored: the value must be a bare http(s) origin and end the line. */
const LAUNCH_ORIGIN =
  /^agentdesk: agent [a-z][a-z0-9-]* model \S+ effort \S+ endpoint (https?:\/\/(?:[A-Za-z0-9._-]{1,253}|\[[0-9A-Fa-f:.]{2,45}\])(?::\d{1,5})?)$/;

/**
 * The origin (scheme, host, port) of the agent's own provider address in a launch line. Undefined for any other line,
 * for `endpoint default` and for a value that holds more than an origin (userinfo, path, query). It is read from pod
 * output, so it is a signal only: never store or show the value as the run's address.
 */
export function launchLineOrigin(line: string): string | undefined {
  return LAUNCH_ORIGIN.exec(line.trim())?.[1];
}

/** Same length and decode rules as `parseTranscript`; anything else is plain text. */
function parseUsage(trimmed: string): UsageWireEntry | undefined {
  const body = USAGE.exec(trimmed)?.[1];
  if (body === undefined || body.length > USAGE_WIRE_MAX_BASE64 || body.length % 4 !== 0) return undefined;
  try {
    const parsed = UsageWireEntry.safeParse(JSON.parse(Buffer.from(body, 'base64').toString('utf8')));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

type AgentLine = NonNullable<ParsedLogLine['agent']>;

function parseAgentState(trimmed: string): AgentLine | undefined {
  if (STATE_WORKING.test(trimmed) || trimmed === 'agentdesk: turn started') return { state: 'working' };
  if (STATE_WAITING.test(trimmed)) return { state: 'waiting', waitingOn: 'background' };
  if (trimmed === 'agentdesk: turn finished') return { state: 'needs_input', source: 'undeclared' };
  const m = STATE_DECIDED.exec(trimmed);
  if (!m) return undefined;
  const [, state, source, payload] = m;
  if (!state || !source || !payload) return undefined;
  const base: AgentLine = { state: AgentState.parse(state), source: AgentStateSource.parse(source) };
  if (payload === '-') return base;
  // Not yet capped to the stored length: the worker redacts the whole text first, then caps (toAgentNote).
  const note = toAgentNoteWire(Buffer.from(payload, 'base64').toString('utf8'));
  return note ? { ...base, note } : base;
}
