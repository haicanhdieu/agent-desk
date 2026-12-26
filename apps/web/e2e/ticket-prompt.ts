/*
 * The built-in ticket prompt in the requirement's own words (#694 for the first two lines; the last three are the
 * ones it keeps). Written out here so that the e2e assertions do not follow whatever the contracts constant holds.
 */
export const DEFAULT_PROMPT_LINES = [
  'Ticket: {{ticket_url}} in {{repository}}. Read it and all its comments before you start, and read it again as you work, because it can change.',
  'Arguments from the user: {{user_args}}',
  'When done, report back on the ticket. Never start a comment with a slash: a comment that starts with / is a command to Agent Desk.',
  'RULE: RAM is capped (/sys/fs/cgroup/memory.max); exceeding it kills the pod. You MUST check memory before heavy tasks and order parallel work to fit, and MUST kill unused processes and shells and delete temp files.',
  'Before you end a turn, run `agentdesk-status done "<one-line summary>"` if the task is complete, or `agentdesk-status needs_input "<your question>"` if you need an answer from the human.',
] as const;

/** The default as the editor holds it, placeholders unfilled. */
export const DEFAULT_PROMPT = DEFAULT_PROMPT_LINES.join('\n');

/** The built-in prompt before #694, written out: a run created then has no snapshot and keeps this text. */
export const LEGACY_PROMPT_LINES = [
  "Ticket: {{ticket_url}} in {{repository}}. Read it and all its comments before you start, and read it again as you work, because it can change. For a ticket on the code host use its command-line client (for example gh); for a ticket on a board use the board's own API with the credentials your environment gives you (the environment variable AGENTDESK_ACCESS_HELP, when set, says how); if your environment gives none for that board, say so in your report and do not guess.",
  'Arguments from the user: {{user_args}}',
  'When done, report back on the ticket. Never start a comment with a slash: a comment that starts with / is a command to Agent Desk.',
  'RULE: RAM is capped (/sys/fs/cgroup/memory.max); exceeding it kills the pod. You MUST check memory before heavy tasks and order parallel work to fit, and MUST kill unused processes and shells and delete temp files.',
  'Before you end a turn, run `agentdesk-status done "<one-line summary>"` if the task is complete, or `agentdesk-status needs_input "<your question>"` if you need an answer from the human.',
] as const;

/** A default's lines as a run's final prompt shows them. The values are inserted as typed (`$&` stays). */
export const filledDefaultPrompt = (
  v: { ticketUrl: string; repository: string; userArgs: string },
  lines: readonly string[] = DEFAULT_PROMPT_LINES,
): string[] =>
  lines.map((line) =>
    line
      .replace('{{ticket_url}}', () => v.ticketUrl)
      .replace('{{repository}}', () => v.repository)
      .replace('{{user_args}}', () => v.userArgs),
  );
