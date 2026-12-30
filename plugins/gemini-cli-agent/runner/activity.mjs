// Gemini CLI activity mapper: hook payloads to provider-neutral activity ops (docs/adr/0108-run-lifecycle.md).
// Pure: no I/O. The hook passes a state object that it persists between hooks; seq and the wire line are the
// neutral activity-line builder's job. Hook input is untrusted text and is only ever used as data.
import { createHash } from 'node:crypto';

// The pinned CLI has no task tool, and no hook tells when a background command ends (spike.json: activityKinds).
export const GEMINI_CAPS = { tasks: 'unsupported', subagents: 'reported', background: 'unsupported' };

const NAME_OK = /^[A-Za-z0-9_-]{1,64}$/;

const isRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const digest = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 16);

/**
 * A payload has no call id: a subagent is known by the time and input of its start, and its end by the same input.
 * Both come from the payload, so a replayed one adds nothing.
 * @param {unknown} payload one Gemini CLI hook input
 * @param {Record<string, unknown>} state mutable, persisted by the caller
 * @returns {object[]} activity ops without seq
 */
export function mapGeminiHook(payload, state) {
  if (!isRecord(payload) || !isRecord(state) || payload.tool_name !== 'invoke_agent') return [];
  const at = typeof payload.timestamp === 'string' ? Date.parse(payload.timestamp) : Number.NaN;
  if (Number.isNaN(at)) return [];
  const time = new Date(at).toISOString();
  const input = isRecord(payload.tool_input) ? payload.tool_input : {};
  const key = digest(input);
  const subs = isRecord(state.subagents) ? state.subagents : (state.subagents = {});

  if (payload.hook_event_name === 'BeforeTool') {
    const id = `sub-${digest([time, key])}`;
    if (subs[id]) return [];
    const name = input.agent_name;
    const op = {
      kind: 'subagent',
      id,
      ...(typeof name === 'string' && NAME_OK.test(name) ? { text: name } : {}),
      status: 'running',
      source: 'delegated',
      startedAt: time,
    };
    subs[id] = { key, op };
    return [op];
  }
  if (payload.hook_event_name !== 'AfterTool') return [];
  const open = Object.values(subs).find((s) => isRecord(s) && s.key === key && s.op);
  if (!open) return [];
  const failed = isRecord(payload.tool_response) && Boolean(payload.tool_response.error);
  const op = { ...open.op, status: failed ? 'failed' : 'completed', endedAt: time };
  delete open.op;
  return [op];
}
