import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { projectConnectionItems } from '@/mocks/dto/connections';
import { ids } from '@/mocks/dto/ids';
import { applyManagedWebhookScenario, webhookMock, type ManagedWebhookScenario } from '@/mocks/msw/connections';
import { mockDb } from '@/mocks/msw/db';
import { server } from '@/mocks/msw/node';
import { scenarios } from '@/mocks/msw/scenarios';
import { renderRoute } from '@/test/renderRoute';

const projectId = ids.project.invoicerApi;
const sourcesPage = `/o/alice/p/${projectId}/desk/sources`;
const jira = projectConnectionItems.jiraBoardOnly;

const projectRow = () => {
  const row = mockDb.state.projects.find((p) => p.id === projectId);
  if (!row) throw new Error('project not in the mock store');
  return row;
};

async function open(scenario: () => void = () => scenarios.projectConnections('github-and-jira')) {
  const rendered = await renderRoute(sourcesPage, { scenario });
  expect(await screen.findByRole('heading', { level: 1, name: 'Sources' })).toBeInTheDocument();
  await screen.findByRole('region', { name: 'Board settings' });
  return rendered;
}
type User = Awaited<ReturnType<typeof open>>['user'];

const block = (side: 'Repository' | 'Board') => within(screen.getByRole('region', { name: `${side} settings` }));

const edit = async (user: User, side: 'repository' | 'board') => {
  await user.click(await screen.findByRole('button', { name: `Edit ${side}` }));
  return within(screen.getByRole('complementary', { name: `Edit ${side}` }));
};

const pickRepository = async (user: User, form: Awaited<ReturnType<typeof edit>>) => {
  await user.click(await form.findByRole('button', { name: /^Repository/ }));
  await user.click(await form.findByRole('radio', { name: 'harbor-labs/invoicer-web' }));
};

const discardDialog = () => screen.findByRole('dialog', { name: 'Discard changes?' });

describe('Sources page: reads and pane', () => {
  it('a failed connections read shows Retry, and Retry brings the blocks back', async () => {
    const { user } = await renderRoute(sourcesPage, {
      scenario: () => {
        scenarios.projectConnections('github-and-jira');
        scenarios.serverError('projectConnections.list');
      },
    });
    const retry = await screen.findByRole('button', { name: 'Retry' }, { timeout: 5000 });
    expect(screen.queryByRole('region', { name: 'Board settings' })).toBeNull();
    server.resetHandlers();
    await user.click(retry);
    expect(await screen.findByRole('region', { name: 'Board settings' })).toBeInTheDocument();
  });

  it('going back to the saved connection brings its saved trigger mode back', async () => {
    const { user } = await open(() => {
      scenarios.projectConnections('github-and-jira');
      Object.assign(projectRow(), { triggerMode: 'polling', pollIntervalSeconds: 300 });
    });
    const form = await edit(user, 'board');
    const connection = form.getByLabelText('Connection');
    await user.selectOptions(connection, projectConnectionItems.githubRepositoryOnly.id);
    expect(form.getByRole('button', { name: 'Save board' })).toBeDisabled();
    await user.selectOptions(connection, jira.id);
    expect(form.getByRole('button', { name: /^Trigger mode/ })).toHaveTextContent('Polling');
  });

  it('editing the other side with unsaved picks asks first: Keep editing stays, Discard opens it', async () => {
    const { user } = await open();
    const form = await edit(user, 'repository');
    await pickRepository(user, form);

    await user.click(screen.getByRole('button', { name: 'Edit board' }));
    await user.click(within(await discardDialog()).getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByRole('complementary', { name: 'Edit repository' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Edit board' }));
    await user.click(within(await discardDialog()).getByRole('button', { name: 'Discard' }));
    expect(screen.getByRole('complementary', { name: 'Edit board' })).toBeInTheDocument();
    expect(screen.queryByRole('complementary', { name: 'Edit repository' })).toBeNull();
    expect(block('Repository').getByText('harbor-labs/invoicer-api')).toBeInTheDocument();
  });

  it('a failed removal says so, and Cancel keeps the board on the project', async () => {
    const { user } = await open();
    scenarios.serverError('projects.update');
    const form = await edit(user, 'board');
    await user.click(form.getByRole('button', { name: 'Remove from project' }));
    const confirm = await screen.findByRole('dialog', { name: 'Remove the board from this project?' });
    await user.click(within(confirm).getByRole('button', { name: 'Remove' }));
    expect(await screen.findByText('Internal server error')).toBeInTheDocument();
    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog', { name: 'Remove the board from this project?' })).toBeNull();
    expect(screen.getByRole('complementary', { name: 'Edit board' })).toBeInTheDocument();
    expect(projectRow().boardConnectionId).toBe(jira.id);
  });
});

describe('Sources page: leaving while a save is in flight', () => {
  /** Holds the save until it is let go: it then reaches the mock API, or answers 500. */
  const holdSave = () => {
    let release = () => {};
    let failing = false;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.patch('*/api/projects/:projectId', async () => {
        await gate;
        return failing ? new HttpResponse(null, { status: 500 }) : undefined;
      }),
    );
    return {
      succeed: () => release(),
      fail: () => {
        failing = true;
        release();
      },
    };
  };

  const saveThenLeave = async () => {
    // No run is in progress, or the switch of repository is refused.
    const rendered = await open(() => {
      scenarios.projectConnections('github-and-jira');
      mockDb.state.runs = [];
    });
    const held = holdSave();
    const form = await edit(rendered.user, 'repository');
    await pickRepository(rendered.user, form);
    await rendered.user.click(form.getByRole('button', { name: 'Save repository' }));
    await form.findByRole('button', { name: 'Saving…' });
    const menu = within(screen.getByRole('navigation', { name: 'Project menu' }));
    await rendered.user.click(menu.getByRole('link', { name: 'Limits' }));
    return { ...rendered, held };
  };

  it('asks nothing and goes on once the save succeeds', async () => {
    const { router, held } = await saveThenLeave();
    expect(screen.queryByRole('dialog', { name: 'Discard changes?' })).toBeNull();
    expect(router.state.location.pathname).toBe(sourcesPage);
    // The question must not be drawn even once on the way out: it would flash and take focus.
    let asked = false;
    const watch = new MutationObserver(() => {
      asked ||= screen.queryByRole('dialog', { name: 'Discard changes?' }) !== null;
    });
    watch.observe(document.body, { childList: true, subtree: true });
    held.succeed();
    await waitFor(() => expect(router.state.location.pathname).toBe(`/o/alice/p/${projectId}/desk/limits`));
    watch.disconnect();
    expect(asked).toBe(false);
    expect(screen.queryByRole('dialog', { name: 'Discard changes?' })).toBeNull();
    expect(projectRow().repoPath).toBe('harbor-labs/invoicer-web');
  });

  it('asks once the save fails, and Keep editing stays with the pick', async () => {
    const { router, user, held } = await saveThenLeave();
    expect(screen.queryByRole('dialog', { name: 'Discard changes?' })).toBeNull();
    held.fail();
    await user.click(within(await discardDialog()).getByRole('button', { name: 'Keep editing' }));
    expect(router.state.location.pathname).toBe(sourcesPage);
    expect(screen.getByRole('complementary', { name: 'Edit repository' })).toBeInTheDocument();
  });
});

describe('Sources page: webhook setup', () => {
  /** The board is on Webhook with a connection whose webhook nobody has set up. */
  const webhookNotSetUp = () => {
    scenarios.projectConnections('github-and-jira');
    projectRow().triggerMode = 'webhook';
    webhookMock.notConfigured = true;
    const row = mockDb.state.connections.find((c) => c.id === jira.id);
    if (!row) throw new Error('no jira connection');
    row.webhook = { available: true, configured: false, configuredAt: null };
  };

  it('Set up webhook on the block saves the secret, says so and closes the dialog', async () => {
    const { user } = await open(webhookNotSetUp);
    await user.click(await block('Board').findByRole('button', { name: 'Set up webhook' }));
    const dialog = await screen.findByRole('dialog', { name: 'Configure webhook' });
    await user.click(await within(dialog).findByRole('button', { name: 'Generate' }));
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Webhook configured for Jira.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Configure webhook' })).toBeNull());
  });

  it('a failed Use Polling shows the error and keeps the board on Webhook', async () => {
    const { user } = await open(webhookNotSetUp);
    scenarios.serverError('projects.update');
    await user.click(await block('Board').findByRole('button', { name: 'Use Polling, every 10 min' }));
    expect(await screen.findByText('Internal server error')).toBeInTheDocument();
    expect(projectRow().triggerMode).toBe('webhook');
  });

  const openManaged = async (s: ManagedWebhookScenario = {}) => {
    const { user } = await open(() => {
      applyManagedWebhookScenario(s);
      scenarios.projectConnections('managed-board', projectId);
      projectRow().triggerMode = 'webhook';
      webhookMock.notConfigured = true;
    });
    await user.click(await block('Board').findByRole('button', { name: 'Set up webhook' }));
    const dialog = await screen.findByRole('dialog', { name: 'Configure webhook' });
    return { user, dialog };
  };

  it('a managed provider creates the webhook from Sources and can remove it again', async () => {
    const { user, dialog } = await openManaged();
    await user.click(await within(dialog).findByRole('button', { name: 'Create webhook' }));
    expect(await screen.findByText('Webhook created.')).toBeInTheDocument();
    await user.click(await within(dialog).findByRole('button', { name: 'Remove from Trello' }));
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    expect(await screen.findByText('Webhook removed. The board is on Polling.')).toBeInTheDocument();
    expect(await within(dialog).findByText('Not created')).toBeInTheDocument();
  });

  it('a webhook already deleted at the provider shows the notice and no success toast', async () => {
    const { user, dialog } = await openManaged({ remove: 'not-found' });
    await user.click(await within(dialog).findByRole('button', { name: 'Create webhook' }));
    await user.click(await within(dialog).findByRole('button', { name: 'Remove from Trello' }));
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    expect(await within(dialog).findByText('This webhook was already deleted in Trello')).toBeInTheDocument();
    expect(screen.queryByText(/^Webhook removed/)).toBeNull();
  });
});
