import { ACTIVITY_CAPS, type ActivityItem, type ActivitySource } from '@agentdesk/contracts';

export interface DeriveCurrentTaskInput {
  tasks: ActivityItem[];
  subagents: ActivityItem[];
  focus: ActivityItem | null;
  action: ActivityItem | null;
  runStatus: string;
}

function capText(text: string): string {
  const chars = [...text];
  if (chars.length <= ACTIVITY_CAPS.textChars) return text;
  return `${chars.slice(0, ACTIVITY_CAPS.textChars - 1).join('')}…`;
}

/**
 * The one line that says what the agent is on: its own plan first (declared), then its running
 * helpers (delegated), then its last tool call while the run is running (observed). A focus or action that a pause
 * cancelled is stale after a resume, so it is skipped until a later op reopens it.
 */
export function deriveCurrentTask(input: DeriveCurrentTaskInput): { text: string; source: ActivitySource } | null {
  const declared =
    input.tasks.find((t) => t.status === 'running') ??
    (input.focus && input.focus.status !== 'cancelled' ? input.focus : null);
  if (declared) return { text: declared.text, source: 'declared' };
  const helpers = input.subagents.filter((s) => s.status === 'running');
  if (helpers.length > 0) return { text: capText(helpers.map((s) => s.text).join(', ')), source: 'delegated' };
  if (input.action && input.action.status !== 'cancelled' && input.runStatus === 'running')
    return { text: input.action.text, source: 'observed' };
  return null;
}
