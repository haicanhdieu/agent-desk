/** Why a run's pod ended without the agent finishing (the cases that resume automatically). */
export const UNEXPECTED_END_KINDS = ['killed', 'lost', 'signal', 'session_gone', 'agent_exit'] as const;
export type UnexpectedEndKind = (typeof UNEXPECTED_END_KINDS)[number];
export interface UnexpectedEnd {
  kind: UnexpectedEndKind;
  exitCode?: number;
  podReason?: string;
}
/** `try`/`max` only on an automatic resume. */
export interface EndNote {
  end: UnexpectedEnd;
  try?: number;
  max?: number;
}

/**
 * What a resumed session is told: why its last pod ended, or the answer a person gave on the ticket. `continue` (an auto
 * requeue) carries no note: the runner adds its own fixed prompt.
 */
export type ResumeNoteInput =
  ({ kind?: 'end' } & EndNote) | { kind: 'reply'; login: string; text: string } | { kind: 'continue' };

/** A pod kill reason is a single plain word; anything else is dropped (it reaches the agent's prompt). */
export const POD_REASON_PATTERN = /^[A-Za-z]{1,40}$/;

/** The reason word when it matches POD_REASON_PATTERN, else undefined. */
export function usablePodReason(reason: string | null | undefined): string | undefined {
  return typeof reason === 'string' && POD_REASON_PATTERN.test(reason) ? reason : undefined;
}

function usableExitCode(code: number | undefined): number | undefined {
  return typeof code === 'number' && Number.isInteger(code) && code >= 0 && code <= 255 ? code : undefined;
}

/** Activity args are plain JSON: a count reaches the prompt only as a whole number of 1..10. */
function usableCount(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 10;
}

/** The bracket of the pod-end reason table (ADR-0108); `memoryLimit` is RUN_POD_MEMORY_LIMIT. Re-checks podReason and exitCode. */
export function resumeBracket(end: UnexpectedEnd, memoryLimit: string): string {
  const exit = usableExitCode(end.exitCode);
  switch (end.kind) {
    case 'killed': {
      const reason = usablePodReason(end.podReason);
      const parts: string[] = [];
      if (reason) parts.push(reason);
      if (exit !== undefined) parts.push(`exit ${exit}`);
      if (reason === 'OOMKilled') parts.push(`limit ${memoryLimit}`);
      return parts.length > 0 ? parts.join(', ') : 'exit unknown';
    }
    case 'lost':
      return 'pod lost, no exit code';
    case 'signal':
      return 'SIGTERM from outside';
    case 'session_gone':
      return 'terminal session died';
    case 'agent_exit':
      return exit !== undefined ? `agent CLI exited with code ${exit}` : 'agent CLI exited';
  }
}

/** Control characters other than newline and tab; a reply reaches the agent as typed input and must not carry them. */
// eslint-disable-next-line no-control-regex -- the point is to match control characters
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f]/g;
const plain = (v: string): string => v.replace(CONTROL_CHARS, '');

/**
 * The note the agent reads as `RESUME_NOTE`. An end note is built only from checked values. A reply note is a fixed frame
 * around the login and the answer, both data: kept whole (no length cap of ours), control characters removed.
 */
export function resumeNoteText(note: Exclude<ResumeNoteInput, { kind: 'continue' }>, memoryLimit: string): string {
  if (note.kind === 'reply') return `Agent Desk: ${plain(note.login)} answered on the ticket:\n${plain(note.text)}`;
  const tries = usableCount(note.try) && usableCount(note.max) ? `, try ${note.try}/${note.max}` : '';
  return `Agent Desk: your last session was killed (${resumeBracket(note.end, memoryLimit)}). Resumed${tries}. Background processes and /tmp are gone.`;
}

export function autoResumeEventText(
  input: { end: UnexpectedEnd; try: number; max: number },
  memoryLimit: string,
): string {
  const tries = usableCount(input.try) && usableCount(input.max) ? `, try ${input.try} of ${input.max}` : '';
  return `The last session was killed (${resumeBracket(input.end, memoryLimit)}). Resuming automatically${tries}.`;
}

export function autoResumeGaveUpText(tries: number): string {
  if (!usableCount(tries)) return 'Gave up resuming automatically.';
  return `Gave up resuming automatically after ${tries} ${tries === 1 ? 'try' : 'tries'}.`;
}
