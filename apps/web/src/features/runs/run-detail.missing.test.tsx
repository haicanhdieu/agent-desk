import { screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { ids } from '@/mocks/dto/ids';
import { mockDb } from '@/mocks/msw/db';
import { applyProjectSpace } from '@/mocks/msw/projectSpaceScenarios';
import { scenarios } from '@/mocks/msw/scenarios';
import { idleDeadlinesAhead } from '@/test/idleDeadline';
import { renderRoute } from '@/test/renderRoute';

// BR-27: a project whose connection was removed says so on a run that is still going; BR-23: no link banner.

const projectId = ids.project.invoicerApi;
const base = `/o/alice/p/${projectId}`;

const setProviders = () => {
  const row = mockDb.state.projects.find((p) => p.id === projectId);
  if (!row) throw new Error('project missing');
  Object.assign(row, { boardProvider: 'jira', codeProvider: 'github' });
};

beforeEach(idleDeadlinesAhead);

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
    expect(screen.getByRole('link', { name: 'Open Connections' })).toHaveAttribute('href', `${base}/desk/connections`);
  });

  it('shows the same notice without Open Connections for a person without connection:create', async () => {
    await renderRoute(`${base}/runs/62`, {
      scenario: () => {
        applyProjectSpace(mockDb, { role: 'member' });
        setProviders();
        scenarios.projectConnectionMissing('code');
      },
    });
    expect(await screen.findByText('GitHub is not connected')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open Connections' })).toBeNull();
  });

  describe('BR-27: the repository connection needs reconnect on a run that is still going', () => {
    const needsReconnect = () => {
      const row = mockDb.state.projects.find((p) => p.id === projectId);
      if (!row) throw new Error('project missing');
      Object.assign(row, { codeProvider: 'github', codeHealth: 'needs_reconnect' });
    };

    it('TC-27.1: a project admin sees the notice with Open Connections to the project Connections page', async () => {
      await renderRoute(`${base}/runs/62`, { scenario: needsReconnect });
      expect(await screen.findByText('Git access needs reconnecting')).toBeInTheDocument();
      expect(screen.getByText('The agent is waiting for your answer')).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Open Connections' })).toHaveAttribute(
        'href',
        `${base}/desk/connections`,
      );
    });

    it.each(['member', 'viewer'] as const)('TC-27.2: a %s sees the text and no link', async (role) => {
      await renderRoute(`${base}/runs/62`, {
        scenario: () => {
          applyProjectSpace(mockDb, { role });
          needsReconnect();
        },
      });
      expect(await screen.findByText('Git access needs reconnecting')).toBeInTheDocument();
      expect(
        screen.getByText(/The repository connection no longer works\. Project admins can fix it\./),
      ).toBeInTheDocument();
      expect(screen.getByText(/Ask an admin of this project to fix it\./)).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'Open Connections' })).toBeNull();
    });

    it('keeps the board reconnect notice when the board shares the repository provider and also needs reconnect', async () => {
      await renderRoute(`${base}/runs/62`, {
        scenario: () => {
          needsReconnect();
          const row = mockDb.state.projects.find((p) => p.id === projectId);
          if (!row) throw new Error('project missing');
          Object.assign(row, { boardProvider: 'github', boardHealth: 'needs_reconnect' });
        },
      });
      expect(await screen.findByText('Git access needs reconnecting')).toBeInTheDocument();
      expect(
        screen.getByText('GitHub no longer accepts this connection. Reconnect it to keep runs starting.'),
      ).toBeInTheDocument();
    });

    it('TC-27.3: the notice is gone once the connection works', async () => {
      await renderRoute(`${base}/runs/62`, { scenario: setProviders });
      expect(await screen.findByText('The agent is waiting for your answer')).toBeInTheDocument();
      expect(screen.queryByText('Git access needs reconnecting')).toBeNull();
    });
  });

  it('shows no not-connected notice and no link banner for a project whose connections work', async () => {
    await renderRoute(`${base}/runs/62`, {
      scenario: setProviders,
    });
    expect(await screen.findByText('The agent is waiting for your answer')).toBeInTheDocument();
    expect(screen.queryByText(/is not connected$/)).toBeNull();
    expect(screen.queryByText(/^Link your /)).toBeNull();
  });
});
