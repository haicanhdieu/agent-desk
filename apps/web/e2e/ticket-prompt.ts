/*
 * The built-in ticket prompt in the requirement's own words (#694). Written out here so that the e2e assertions do not
 * follow whatever the contracts constant holds.
 */
export const DEFAULT_PROMPT_LINES = [
  'Ticket: {{ticket_url}} in {{repository}}. Read it and all its comments before you start, and read it again as you work, because it can change.',
  'Arguments from the user: {{user_args}}',
] as const;

/** The default as the editor holds it, placeholders unfilled. */
export const DEFAULT_PROMPT = DEFAULT_PROMPT_LINES.join('\n');

/** A default's lines as a run's final prompt shows them. The values are inserted as typed (`$&` stays). */
export const filledDefaultPrompt = (v: { ticketUrl: string; repository: string; userArgs: string }): string[] =>
  DEFAULT_PROMPT_LINES.map((line) =>
    line
      .replace('{{ticket_url}}', () => v.ticketUrl)
      .replace('{{repository}}', () => v.repository)
      .replace('{{user_args}}', () => v.userArgs),
  );

/** The built-in scheduled-run prompt (#750), written out by hand for the same reason. */
export const DEFAULT_SCHEDULE_PROMPT =
  'Repository: {{repository}}. This run was started by a schedule and has no ticket. Work in the checked-out repository.';

/** The scheduled default as a run's final prompt shows it. */
export const filledSchedulePrompt = (repository: string): string =>
  DEFAULT_SCHEDULE_PROMPT.replace('{{repository}}', () => repository);
