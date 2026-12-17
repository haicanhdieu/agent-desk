import type { ActivityItem, ActivitySource } from '@agentdesk/contracts';

export interface DeriveCurrentTaskInput {
  tasks: ActivityItem[];
  subagents: ActivityItem[];
  focus: ActivityItem | null;
  action: ActivityItem | null;
  runStatus: string;
}

/**
 * The one line that says what the agent is on: its own plan first (declared), then its running
 * helpers (delegated), then its last tool call while the run is running (observed).
 */
export function deriveCurrentTask(input: DeriveCurrentTaskInput): { text: string; source: ActivitySource } | null {
  const declared = input.tasks.find((t) => t.status === 'running') ?? input.focus;
  if (declared) return { text: declared.text, source: 'declared' };
  const helpers = input.subagents.filter((s) => s.status === 'running');
  if (helpers.length > 0) return { text: helpers.map((s) => s.text).join(', '), source: 'delegated' };
  if (input.action && input.runStatus === 'running') return { text: input.action.text, source: 'observed' };
  return null;
}
