import { DEFAULT_SCHEDULE_PROMPT_TEMPLATE } from '@agentdesk/contracts';
import { useQuery } from '@tanstack/react-query';
import type { PromptPreview } from '@/components/PromptSystemPart';
import { deskQueries } from './queries';

/**
 * The system lines of a scheduled spawner's run: the repository line, then the rest of the built-in schedule template.
 * A scheduled run never reads the ticket template, so the server's ticket lines play no part here.
 */
export function scheduleSystemLines(repository: string): string[] {
  return [
    `Repository: ${repository}. Work on its default branch. There is no ticket.`,
    ...DEFAULT_SCHEDULE_PROMPT_TEMPLATE.split('\n').slice(1),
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
      systemLines: repository === undefined ? query.data.systemLines : scheduleSystemLines(repository),
    };
  }
  if (query.isError) return { state: 'error', onRetry: () => void query.refetch() };
  return { state: 'loading' };
}
