import { LinkedAccountsDto } from '@agentdesk/contracts';
import { ids } from './ids';

// What `GET /api/me/linked-accounts` answers for Kim Hale: two GitHub accounts (several per tool are allowed), GitLab
// with none and one project that needs it, and one Jira account. The Profile stories, route tests and the mock e2e
// share them.

const account = (n: number, login: string, linkedAt: string) => ({
  id: `9a000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  login,
  linkedAt,
});

export const linkedAccountShowcase = {
  githubPrimary: account(1, 'kim-hale', '2026-11-03T09:00:00.000Z'),
  githubWork: account(2, 'kim-hale-work', '2026-11-21T09:00:00.000Z'),
  jira: account(3, 'kim.hale', '2026-11-18T09:00:00.000Z'),
  /** The projects that cannot start runs until the person links GitLab. */
  gitlabNeededBy: [{ projectId: ids.project.invoicerWeb, projectName: 'invoicer-web', orgSlug: 'harbor-labs' }],
} as const;

const { githubPrimary, githubWork, jira, gitlabNeededBy } = linkedAccountShowcase;

export const linkedAccountFixtures: LinkedAccountsDto = LinkedAccountsDto.parse([
  { provider: 'github', accounts: [githubPrimary, githubWork], neededBy: [] },
  { provider: 'gitlab', accounts: [], neededBy: gitlabNeededBy },
  { provider: 'jira', accounts: [jira], neededBy: [] },
]);
