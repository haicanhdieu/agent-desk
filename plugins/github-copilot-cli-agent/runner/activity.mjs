// GitHub Copilot CLI activity mapper: hook payloads to provider-neutral activity ops (docs/adr/0108-run-lifecycle.md).
// Pure: no I/O. The hook passes a state object that it persists between hooks; seq and the wire line are the
// neutral activity-line builder's job. Hook input is untrusted text and is only ever used as data.
import { createHash } from 'node:crypto';

// The to-do list is written by SQL, so no payload carries it (spike.json: activityKinds).
export const COPILOT_CAPS = { tasks: 'unsupported', subagents: 'reported', background: 'reported' };

const NAME_OK = /^[A-Za-z0-9_-]{1,64}$/;
const ID_OK = /^[A-Za-z0-9._:-]{1,120}$/;

const isRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v) => (typeof v === 'string' ? v : '');
const digest = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 16);
const bag = (state, key) => (isRecord(state[key]) ? state[key] : (state[key] = {}));

/** The one payload with camelCase fields and no `hook_event_name`. @param {unknown} p */
export const isSubagentStart = (p) =>
  isRecord(p) && p.hook_event_name === undefined && typeof p.agent_id === 'string' && typeof p.agentName === 'string';

/** A payload's time is an ISO string, or milliseconds in the camelCase ones. */
const toTime = (v) => {
  const ms = typeof v === 'number' ? v : Date.parse(str(v));
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
};

/** Ends an item once: a replayed end finds it ended and gives nothing. */
const end = (item, status, time) => {
  if (!item?.op) return [];
  const op = { ...item.op, status, endedAt: time };
  delete item.op;
  return [op];
};

function mapSubagent(payload, state, time) {
  const agent = str(payload.agent_id);
  if (!ID_OK.test(agent)) return [];
  const subs = bag(state, 'subagents');
  const id = `sub-${agent}`;
  if (!isSubagentStart(payload)) return end(subs[id], 'completed', time);
  if (subs[id]) return [];
  const name = str(payload.agentName);
  const op = {
    kind: 'subagent',
    id,
    ...(NAME_OK.test(name) ? { text: name } : {}),
    status: 'running',
    source: 'delegated',
    startedAt: time,
  };
  subs[id] = { op };
  return [op];
}

// A background command starts with an async Bash call whose answer names its shell, and ends with the CLI's
// completion notice for that shell. Shell numbers start over in a new pod, so the id holds the start time too.
function mapBackgroundStart(payload, state, time) {
  if (payload.tool_name !== 'Bash' || !isRecord(payload.tool_input) || payload.tool_input.mode !== 'async') return [];
  const answer = isRecord(payload.tool_result) ? str(payload.tool_result.text_result_for_llm) : '';
  const shell = /^<command started in background with shellId: (\w{1,32})>/.exec(answer)?.[1];
  if (shell === undefined) return [];
  const key = `${str(payload.session_id)}:${shell}`;
  const id = `bg-${digest([time, key])}`;
  const shells = bag(state, 'background');
  if (shells[id]) return [];
  // The command and its description are model text and never go out.
  const op = {
    kind: 'background',
    id,
    text: 'Background shell',
    status: 'running',
    source: 'observed',
    startedAt: time,
  };
  shells[id] = { key, op };
  return [op];
}

function mapBackgroundEnd(payload, state, time) {
  if (payload.notification_type !== 'shell_completed') return [];
  const message = str(payload.message);
  const shell = /\(shellId: (\w{1,32})\)/.exec(message)?.[1];
  const key = `${str(payload.sessionId)}:${shell}`;
  const open = Object.values(bag(state, 'background')).find((s) => isRecord(s) && s.key === key && s.op);
  return end(open, message.includes('has completed successfully') ? 'completed' : 'failed', time);
}

/**
 * @param {unknown} payload one Copilot CLI hook input
 * @param {Record<string, unknown>} state mutable, persisted by the caller
 * @returns {object[]} activity ops without seq
 */
export function mapCopilotHook(payload, state) {
  if (!isRecord(payload) || !isRecord(state)) return [];
  const time = toTime(payload.timestamp);
  if (time === undefined) return [];
  if (isSubagentStart(payload) || payload.hook_event_name === 'SubagentStop') return mapSubagent(payload, state, time);
  if (payload.hook_event_name === 'PostToolUse') return mapBackgroundStart(payload, state, time);
  if (payload.hook_event_name === 'Notification') return mapBackgroundEnd(payload, state, time);
  return [];
}
