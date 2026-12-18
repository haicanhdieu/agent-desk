import { useQuery } from '@tanstack/react-query';
import type { PromptPreview } from '@/components/PromptSystemPart';
import { deskQueries } from './queries';

/** The lines that only make sense with a ticket: the ticket, the command arguments and the report on the ticket. */
const TICKET_LINE = /^(Ticket:|Arguments from the user|When done, report on the ticket)/;

/**
 * The system lines of a scheduled spawner's run: the repository line instead of the ticket ones, then the rest. The
 * server's list is the ticket one; a firing has no ticket, no command arguments and nothing to report back on.
 */
export function scheduleSystemLines(systemLines: string[], repository: string): string[] {
  return [
    `Repository: ${repository}. Work on its default branch. There is no ticket.`,
    ...systemLines.filter((line) => !TICKET_LINE.test(line)),
  ];
}

/**
 * The server's system lines for the rule form's read-only part, in the shape `PromptSystemPart` takes. With a
 * `repository` the spawner is scheduled and the lines are the ticketless ones.
 */
export function usePromptPreview(org: string, projectId: string, enabled: boolean, repository?: string): PromptPreview {
  const query = useQuery({ ...deskQueries.promptPreview(org, projectId), enabled });
  if (query.data) {
    return {
      state: 'ready',
      systemLines:
        repository === undefined ? query.data.systemLines : scheduleSystemLines(query.data.systemLines, repository),
    };
  }
  if (query.isError) return { state: 'error', onRetry: () => void query.refetch() };
  return { state: 'loading' };
}
