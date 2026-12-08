import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ids } from '@/mocks/dto/ids';
import { mockDb } from '@/mocks/msw/db';
import { applyProjectSpace } from '@/mocks/msw/projectSpaceScenarios';
import { scenarios } from '@/mocks/msw/scenarios';
import { renderRoute } from '@/test/renderRoute';

// BR-27: a project whose connection was removed says so on a run that is still going; BR-23: no link banner.

const projectId = ids.project.invoicerApi;
const base = `/o/alice/p/${projectId}`;

const setProviders = () => {
  const row = mockDb.state.projects.find((p) => p.id === projectId);
  if (!row) throw new Error('project missing');
  Object.assign(row, { boardProvider: 'jira', codeProvider: 'github' });
};

describe('run detail, removed connection', () => {
  it('shows the not-connected notice with Open Connections for an admin with connection:create', async () => {
    await renderRoute(`${base}/runs/62`, {
      scenario: () => {
        setProviders();
        scenarios.projectConnectionMissing('board');
      },
    });
    expect(await screen.findByText('Jira is not connected')).toBeInTheDocument();
    expect(
      screen.getByText(
        "This project's board connection was removed. Runs cannot start from it until an admin connects Jira again.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Connections' })).toHaveAttribute(
      'href',
      '/o/alice/settings/connections',
    );
  });

  it('shows the same notice without Open Connections for a person without connection:create', async () => {
    await renderRoute(`${base}/runs/62`, {
      scenario: () => {
        applyProjectSpace(mockDb, { role: 'projectAdmin' });
        setProviders();
        scenarios.projectConnectionMissing('code');
      },
    });
    expect(await screen.findByText('GitHub is not connected')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open Connections' })).toBeNull();
  });

  it('shows no not-connected notice and no link banner for a project whose connections work', async () => {
    await renderRoute(`${base}/runs/62`, {
      scenario: () => {
        setProviders();
        const row = mockDb.state.projects.find((p) => p.id === projectId);
        if (row) Object.assign(row, { boardLinkRequired: true, codeLinkRequired: true });
      },
    });
    expect(await screen.findByText('The agent is waiting for your answer')).toBeInTheDocument();
    expect(screen.queryByText(/is not connected$/)).toBeNull();
    expect(screen.queryByText(/^Link your /)).toBeNull();
  });
});
