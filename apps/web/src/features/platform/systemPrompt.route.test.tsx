import { screen, waitFor, within } from '@testing-library/react';
import { http } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';
import { customTemplateText, defaultTemplateText } from '@/mocks';
import { promptTemplateDto } from '@/mocks/dto/promptTemplates';
import { problemResponse } from '@/mocks/msw/http';
import { server } from '@/mocks/msw/node';
import {
  createPromptTemplate,
  setPromptTemplateScenario,
  type PromptTemplateScenario,
} from '@/mocks/msw/promptTemplateScenarios';
import { scenarios } from '@/mocks/msw/scenarios';
import { renderRoute } from '@/test/renderRoute';

// Real route and the real guard of the platform shell; only the data behind the API is the mock.
const PATH = '/platform/system-prompt';
const LIST = '/api/platform/prompt-templates';
const ready = () => screen.findByRole('heading', { level: 1, name: 'System prompt' });
const editor = () => screen.getByRole('textbox', { name: 'System prompt template' });
const asAdmin =
  (scenario: PromptTemplateScenario = 'default') =>
  () => {
    scenarios.platform('platformAdminOrgs');
    setPromptTemplateScenario(scenario);
  };
const seen: string[] = [];
const track = () => {
  seen.length = 0;
  server.events.on('request:start', ({ request }) => {
    seen.push(`${request.method} ${new URL(request.url).pathname}`);
  });
};
const count = (entry: string) => seen.filter((s) => s === entry).length;
const tag = () => within(screen.getByRole('region', { name: 'Ticket-execution prompt' }));

afterEach(() => {
  server.events.removeAllListeners();
});

describe('System prompt page: reading', () => {
  it('BR-3: an empty list shows the default text tagged Default', async () => {
    await renderRoute(PATH, { scenario: asAdmin() });
    await ready();
    await waitFor(() => expect(editor()).toHaveValue(defaultTemplateText));
    expect(tag().getByText('Default')).toBeInTheDocument();
  });

  it('one saved template shows its text tagged Customized', async () => {
    await renderRoute(PATH, { scenario: asAdmin('customized') });
    await ready();
    await waitFor(() => expect(editor()).toHaveValue(customTemplateText));
    expect(tag().getByText('Customized')).toBeInTheDocument();
  });

  it('a failed read shows the load error with Retry, and Retry loads the page', async () => {
    const { user } = await renderRoute(PATH, { scenario: asAdmin('listError') });
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
    setPromptTemplateScenario('default');
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(editor()).toHaveValue(defaultTemplateText));
  });

  it('a 403 on the read shows the no-access page', async () => {
    server.use(http.get(LIST, () => problemResponse({ status: 403, title: 'Forbidden', type: 'forbidden' })));
    await renderRoute(PATH, { scenario: asAdmin() });
    expect(await screen.findByRole('heading', { name: "You don't have access" })).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'System prompt template' })).not.toBeInTheDocument();
  });

  it('BR-1: a tenant user sees the forbidden page and no editor', async () => {
    await renderRoute(PATH, { scenario: () => scenarios.platform('ownerNoPlatform') });
    expect(await screen.findByRole('heading', { name: "You don't have access" })).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'System prompt template' })).not.toBeInTheDocument();
  });
});

describe('System prompt page: saving', () => {
  it('Save with an empty list POSTs, shows the toast and tags Customized', async () => {
    track();
    const { user } = await renderRoute(PATH, { scenario: asAdmin() });
    await ready();
    await waitFor(() => expect(editor()).toHaveValue(defaultTemplateText));
    await user.type(editor(), '\nMore.');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('System prompt saved')).toBeInTheDocument();
    expect(count(`POST ${LIST}`)).toBe(1);
    expect(seen.some((s) => s.startsWith('PUT '))).toBe(false);
    await waitFor(() => expect(tag().getByText('Customized')).toBeInTheDocument());
    expect(editor()).toHaveValue(`${defaultTemplateText}\nMore.`);
  });

  it('Save with one saved template PUTs to its id', async () => {
    track();
    const { user } = await renderRoute(PATH, { scenario: asAdmin('customized') });
    await ready();
    await waitFor(() => expect(editor()).toHaveValue(customTemplateText));
    await user.type(editor(), '\nMore.');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('System prompt saved')).toBeInTheDocument();
    expect(count(`PUT ${LIST}/${promptTemplateDto.id}`)).toBe(1);
    expect(seen.some((s) => s.startsWith('POST ') && s.endsWith('prompt-templates'))).toBe(false);
  });

  it('a 409 on create shows the save banner, reads the list again and the next Save PUTs', async () => {
    track();
    // Another admin saved first: the row exists when our create is answered with 409.
    server.use(
      http.post(
        LIST,
        () => {
          createPromptTemplate({ purpose: 'ticket-execution', template: customTemplateText });
          return problemResponse({ status: 409, title: 'Conflict', type: 'conflict' });
        },
        { once: true },
      ),
    );
    const { user } = await renderRoute(PATH, { scenario: asAdmin() });
    await ready();
    await waitFor(() => expect(editor()).toHaveValue(defaultTemplateText));
    await user.type(editor(), '\nMore.');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Could not save. Nothing was applied.')).toBeInTheDocument();
    await waitFor(() => expect(count(`GET ${LIST}`)).toBe(2));
    expect(editor()).toHaveValue(`${defaultTemplateText}\nMore.`);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('System prompt saved')).toBeInTheDocument();
    expect(seen.some((s) => s.startsWith('PUT '))).toBe(true);
  });

  it('a server error keeps the text and shows the save banner', async () => {
    const { user } = await renderRoute(PATH, { scenario: asAdmin('saveServerError') });
    await ready();
    await waitFor(() => expect(editor()).toHaveValue(customTemplateText));
    await user.type(editor(), '\nMore.');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Could not save. Nothing was applied.')).toBeInTheDocument();
    expect(editor()).toHaveValue(`${customTemplateText}\nMore.`);
    expect(screen.queryByText('System prompt saved')).not.toBeInTheDocument();
  });
});

describe('System prompt page: preview', () => {
  it('Preview shows the rendered prompt, saves nothing and keeps the tag', async () => {
    track();
    const { user } = await renderRoute(PATH, { scenario: asAdmin() });
    await ready();
    await waitFor(() => expect(editor()).toHaveValue(defaultTemplateText));
    await user.click(screen.getByRole('button', { name: 'Preview' }));
    const pre = await screen.findByLabelText('Rendered prompt');
    expect(pre).toHaveTextContent('https://github.com/acme/widgets/issues/7');
    expect(count('POST /api/platform/prompt-previews')).toBe(1);
    expect(seen.some((s) => s === `POST ${LIST}` || s.startsWith('PUT '))).toBe(false);
    expect(tag().getByText('Default')).toBeInTheDocument();
  });

  it('a failed preview says so and keeps the text', async () => {
    const { user } = await renderRoute(PATH, { scenario: asAdmin('previewError') });
    await ready();
    await waitFor(() => expect(editor()).toHaveValue(defaultTemplateText));
    await user.click(screen.getByRole('button', { name: 'Preview' }));
    expect(await screen.findByText('Could not render the preview. Your text is untouched.')).toBeInTheDocument();
    expect(editor()).toHaveValue(defaultTemplateText);
  });
});

describe('System prompt page: restore default', () => {
  const confirm = async (user: { click: (e: Element) => Promise<void> }) => {
    await user.click(screen.getByRole('button', { name: 'Restore default' }));
    const dialog = await screen.findByRole('dialog', { name: 'Restore the default prompt?' });
    await user.click(within(dialog).getByRole('button', { name: 'Restore default' }));
    return dialog;
  };

  it('with a saved template DELETEs it, reads the list again and shows the toast', async () => {
    track();
    const { user } = await renderRoute(PATH, { scenario: asAdmin('customized') });
    await ready();
    await waitFor(() => expect(editor()).toHaveValue(customTemplateText));
    await confirm(user);
    expect(await screen.findByText('Default prompt restored')).toBeInTheDocument();
    expect(count(`DELETE ${LIST}/${promptTemplateDto.id}`)).toBe(1);
    expect(count(`GET ${LIST}`)).toBe(2);
    await waitFor(() => expect(editor()).toHaveValue(defaultTemplateText));
    expect(tag().getByText('Default')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('with the default in force sends no request and shows no toast or error', async () => {
    track();
    const { user } = await renderRoute(PATH, { scenario: asAdmin() });
    await ready();
    await waitFor(() => expect(editor()).toHaveValue(defaultTemplateText));
    await user.type(editor(), '\nMore.');
    await confirm(user);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(seen.some((s) => s.startsWith('DELETE '))).toBe(false);
    expect(screen.queryByText('Default prompt restored')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(editor()).toHaveValue(defaultTemplateText);
  });

  it('a DELETE answered 404 refreshes the page silently', async () => {
    track();
    const { user } = await renderRoute(PATH, { scenario: asAdmin('deleteNotFound') });
    await ready();
    await waitFor(() => expect(editor()).toHaveValue(customTemplateText));
    await confirm(user);
    await waitFor(() => expect(count(`GET ${LIST}`)).toBe(2));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.queryByText('Default prompt restored')).not.toBeInTheDocument();
    expect(screen.queryByText('Could not restore. Nothing was applied.')).not.toBeInTheDocument();
  });

  it('a DELETE answered 500 keeps the dialog open with its error', async () => {
    const { user } = await renderRoute(PATH, { scenario: asAdmin('deleteServerError') });
    await ready();
    await waitFor(() => expect(editor()).toHaveValue(customTemplateText));
    const dialog = await confirm(user);
    expect(await within(dialog).findByText('Could not restore. Nothing was applied.')).toBeInTheDocument();
    expect(screen.queryByText('Default prompt restored')).not.toBeInTheDocument();
  });
});

describe('System prompt page: navigation', () => {
  it('TC-2.1: the menu item opens the page and is the current item', async () => {
    const { user, router } = await renderRoute('/platform/orgs', { scenario: asAdmin() });
    const menu = await screen.findByRole('navigation', { name: 'Platform menu' });
    await user.click(within(menu).getByRole('link', { name: 'System prompt' }));
    await ready();
    expect(router.state.location.pathname).toBe(PATH);
    expect(within(menu).getByRole('link', { name: 'System prompt' })).toHaveAttribute('aria-current', 'page');
  });
});
