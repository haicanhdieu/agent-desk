import type { TicketKind } from '@agentdesk/contracts';

export type PromptSource = { skillName: string } | { customPrompt: string };

/** A run started by a spawner with no ticket (a schedule or Run now): it works on the repository. */
export type TicketlessPromptInput = PromptSource & {
  ticket: null;
  repository: string;
  /** The schedule prompt template text (the run's snapshot, or the default for a run without one). */
  template: string;
};

export type TicketPromptInput = PromptSource & {
  ticket?: undefined;
  ticketKind: TicketKind;
  /** The ticket reference exactly as the provider writes it (`#7`, `!5`); never a parsed number. */
  ticketRef: string;
  /** The ticket prompt template text (the run's snapshot, or the default for a run without one). */
  template: string;
  /** The ticket's web URL, filled into `{{ticket_url}}`. */
  ticketUrl: string;
  repoPath: string;
  /** Untrusted user text; the prompt is passed to the runner as data (env var), never through a shell. */
  args: string;
};

export type PromptInput = TicketPromptInput | TicketlessPromptInput;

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

/** The skill line (or custom prompt) of a ticketless run, then the schedule template. */
function buildTicketlessPrompt(p: TicketlessPromptInput): string {
  const where = p.repository === '' ? '' : ` in ${oneLine(p.repository)}`;
  const first = 'customPrompt' in p ? p.customPrompt : `Use the skill "${oneLine(p.skillName)}"${where}.`;
  const body = renderPromptTemplate(p.template, {
    ticketUrl: '',
    repository: p.repository,
    userArgs: '',
  });
  return `${first}\n${body}`;
}
