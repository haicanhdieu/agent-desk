import { DEFAULT_SCHEDULE_PROMPT_TEMPLATE, type TicketKind } from '@agentdesk/contracts';

export type PromptSource = { skillName: string } | { customPrompt: string };

/** A run started by a spawner with no ticket (a schedule or Run now): it works on the repository. */
export type TicketlessPromptInput = PromptSource & {
  ticket: null;
  repository: string;
};

export type TicketPromptInput = PromptSource & {
  ticket?: undefined;
  ticketKind: TicketKind;
  /** The ticket reference exactly as the provider writes it (`#7`, `!5`); never a parsed number. */
  ticketRef: string;
  /** The ticket prompt template text (the run's snapshot, or the legacy default for a run without one). */
  template: string;
  /** The ticket's web URL, filled into `{{ticket_url}}`. */
  ticketUrl: string;
  repoPath: string;
  /** Untrusted user text; the prompt is passed to the runner as data (env var), never through a shell. */
  args: string;
};

export type PromptInput = TicketPromptInput | TicketlessPromptInput;

/**
 * The ticket template of a run with no snapshot. Intake stores a template on every ticket run, so only runs created
 * before it did have none: they keep the default they were created with. Frozen: MUST NOT follow the current default.
 */
export const LEGACY_DEFAULT_TICKET_PROMPT_TEMPLATE = [
  "Ticket: {{ticket_url}} in {{repository}}. Read it and all its comments before you start, and read it again as you work, because it can change. For a ticket on the code host use its command-line client (for example gh); for a ticket on a board use the board's own API with the credentials your environment gives you (the environment variable AGENTDESK_ACCESS_HELP, when set, says how); if your environment gives none for that board, say so in your report and do not guess.",
  'Arguments from the user: {{user_args}}',
  'When done, report back on the ticket. Never start a comment with a slash: a comment that starts with / is a command to Agent Desk.',
  'RULE: RAM is capped (/sys/fs/cgroup/memory.max); exceeding it kills the pod. You MUST check memory before heavy tasks and order parallel work to fit, and MUST kill unused processes and shells and delete temp files.',
  'Before you end a turn, run `agentdesk-status done "<one-line summary>"` if the task is complete, or `agentdesk-status needs_input "<your question>"` if you need an answer from the human.',
].join('\n');

/** Collapses line terminators so an interpolated value can never add lines to the template. */
const oneLine = (v: string): string => v.replace(/[\r\n\u2028\u2029]+/g, ' ');

/** Picks the prompt source of a rule or run row: the skill wins; a null skill falls back to the prompt. */
export function promptSourceOf(row: { skillName: string | null; prompt: string | null }): PromptSource {
  if (row.skillName !== null) return { skillName: row.skillName };
  if (row.prompt !== null) return { customPrompt: row.prompt };
  throw new Error('run has neither a skill nor a prompt');
}

const PLACEHOLDER = /\{\{(ticket_url|repository|user_args)\}\}/g;

/**
 * Fills the three placeholders of a template in one pass: a value is never scanned again, so text typed into
 * the arguments cannot add or expand a placeholder. Unknown `{{x}}` stays literal. Values are one line.
 */
export function renderPromptTemplate(
  template: string,
  v: { ticketUrl: string; repository: string; userArgs: string },
): string {
  return template.replace(PLACEHOLDER, (_m, name: string) => {
    if (name === 'ticket_url') return oneLine(v.ticketUrl);
    if (name === 'repository') return oneLine(v.repository);
    return oneLine(v.userArgs);
  });
}

/** The skill line or the custom prompt text, a newline, then the rendered template. */
export function buildPrompt(p: PromptInput): string {
  if (p.ticket === null) return buildTicketlessPrompt(p);
  const kind = p.ticketKind === 'pr' ? 'pull request' : 'issue';
  // A project with no repository has an empty repo path: the line then names no repository.
  const where = p.repoPath === '' ? '' : ` in ${oneLine(p.repoPath)}`;
  const first =
    'customPrompt' in p
      ? p.customPrompt
      : `Use the skill "${oneLine(p.skillName)}" on ${kind} ${oneLine(p.ticketRef)}${where}.`;
  const body = renderPromptTemplate(p.template, { ticketUrl: p.ticketUrl, repository: p.repoPath, userArgs: p.args });
  return `${first}\n${body}`;
}

/** The skill line (or custom prompt) of a ticketless run, then the schedule template; no ticket template is read. */
function buildTicketlessPrompt(p: TicketlessPromptInput): string {
  const where = p.repository === '' ? '' : ` in ${oneLine(p.repository)}`;
  const first = 'customPrompt' in p ? p.customPrompt : `Use the skill "${oneLine(p.skillName)}"${where}.`;
  const body = renderPromptTemplate(DEFAULT_SCHEDULE_PROMPT_TEMPLATE, {
    ticketUrl: '',
    repository: p.repository,
    userArgs: '',
  });
  return `${first}\n${body}`;
}
