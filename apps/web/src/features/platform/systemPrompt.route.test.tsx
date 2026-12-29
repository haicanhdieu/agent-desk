import { screen, waitFor, within } from '@testing-library/react';
import { http } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';
import { customTemplateText, defaultTemplateText } from '@/mocks';
import { promptTemplateDto, scheduledCustomTemplateText } from '@/mocks/dto/promptTemplates';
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

const SCHEDULED = `${PATH}?type=schedule`;
const SCHEDULED_DEFAULT =
  'Repository: {{repository}}. This run was started by a schedule and has no ticket. Work in the checked-out repository.';
const byCommand = () => screen.getByRole('tab', { name: /^By command/ });
const scheduled = () => screen.getByRole('tab', { name: /^Scheduled/ });
const region = (name: 'Ticket-execution prompt' | 'Scheduled-run prompt') =>
  within(screen.getByRole('region', { name }));
const scheduledRegion = () => region('Scheduled-run prompt');
const shows = (text: string) => waitFor(() => expect(editor()).toHaveValue(text));
const save = () => screen.getByRole('button', { name: 'Save' });
/** The JSON bodies of the POSTs to `path`; each request then goes on to the mock API. */
const bodiesOfPost = (path: string) => {
  const bodies: unknown[] = [];
  server.use(
    http.post(path, async ({ request }) => {
      bodies.push(await request.clone().json());
    }),
  );
  return bodies;
};
/** Both prompts saved. */
const asBothCustomized = () => {
  asAdmin('customized')();
  createPromptTemplate({ purpose: 'schedule-execution', template: scheduledCustomTemplateText });
};

describe('System prompt page: the Scheduled tab', () => {
  it('Scheduled shows its default', async () => {
    await renderRoute(SCHEDULED, { scenario: asAdmin() });
    await ready();
    await shows(SCHEDULED_DEFAULT);
    expect(scheduled()).toHaveAttribute('aria-selected', 'true');
    expect(scheduledRegion().getByText('Default')).toBeInTheDocument();
  });

  it.each([
    { scenario: 'customized', command: [customTemplateText, 'Customized'], schedule: [SCHEDULED_DEFAULT, 'Default'] },
    {
      scenario: 'scheduleCustomized',
      command: [defaultTemplateText, 'Default'],
      schedule: [scheduledCustomTemplateText, 'Customized'],
    },
  ] as const)('each tab shows its own saved text and tag: $scenario', async ({ scenario, command, schedule }) => {
    const { user } = await renderRoute(PATH, { scenario: asAdmin(scenario) });
    await ready();
    await shows(command[0]);
    expect(region('Ticket-execution prompt').getByText(command[1])).toBeInTheDocument();
    await user.click(scheduled());
    await shows(schedule[0]);
    expect(scheduledRegion().getByText(schedule[1])).toBeInTheDocument();
  });

  it('a bad type in the URL opens By command', async () => {
    await renderRoute(`${PATH}?type=bogus`, { scenario: asAdmin() });
    await ready();
    await shows(defaultTemplateText);
    expect(byCommand()).toHaveAttribute('aria-selected', 'true');
  });

  it('pressing Scheduled puts type=schedule in the URL and keeps focus on the tab', async () => {
    const { user, router } = await renderRoute(PATH, { scenario: asAdmin() });
    await ready();
    await shows(defaultTemplateText);
    await user.click(scheduled());
    await shows(SCHEDULED_DEFAULT);
    expect(router.state.location.search).toEqual({ type: 'schedule' });
    expect(scheduled()).toHaveFocus();
    await user.click(byCommand());
    await shows(defaultTemplateText);
    expect(router.state.location.search).toEqual({});
  });

  it('saving Scheduled creates purpose schedule-execution and leaves By command alone', async () => {
    const posted = bodiesOfPost(LIST);
    const { user } = await renderRoute(SCHEDULED, { scenario: asAdmin() });
    await ready();
    await shows(SCHEDULED_DEFAULT);
    await user.type(editor(), ' More.');
    await user.click(save());
    expect(await screen.findByText('System prompt saved')).toBeInTheDocument();
    expect(posted).toEqual([{ purpose: 'schedule-execution', template: `${SCHEDULED_DEFAULT} More.` }]);
    await waitFor(() => expect(scheduledRegion().getByText('Customized')).toBeInTheDocument());
    await user.click(byCommand());
    await shows(defaultTemplateText);
    expect(region('Ticket-execution prompt').getByText('Default')).toBeInTheDocument();
  });

  it('restoring Scheduled deletes its own row and leaves By command alone', async () => {
    track();
    const { user } = await renderRoute(SCHEDULED, { scenario: asBothCustomized });
    await ready();
    await shows(scheduledCustomTemplateText);
    await user.click(screen.getByRole('button', { name: 'Restore default' }));
    const dialog = await screen.findByRole('dialog', { name: 'Restore the default prompt?' });
    await user.click(within(dialog).getByRole('button', { name: 'Restore default' }));
    expect(await screen.findByText('Default prompt restored')).toBeInTheDocument();
    await shows(SCHEDULED_DEFAULT);
    expect(scheduledRegion().getByText('Default')).toBeInTheDocument();
    expect(seen.filter((s) => s.startsWith('DELETE '))).toHaveLength(1);
    expect(count(`DELETE ${LIST}/${promptTemplateDto.id}`)).toBe(0);
    await user.click(byCommand());
    await shows(customTemplateText);
    expect(region('Ticket-execution prompt').getByText('Customized')).toBeInTheDocument();
  });

  it('a save that ends after a tab switch lands in its own tab', async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.post(LIST, async () => {
        await held;
      }),
    );
    const { user } = await renderRoute(PATH, { scenario: asAdmin() });
    await ready();
    await shows(defaultTemplateText);
    await user.type(editor(), ' draft');
    await user.click(scheduled());
    await shows(SCHEDULED_DEFAULT);
    await user.type(editor(), ' More.');
    await user.click(save());
    await user.click(byCommand());
    release();
    expect(await screen.findByText('System prompt saved')).toBeInTheDocument();
    expect(editor()).toHaveValue(`${defaultTemplateText} draft`);
    expect(region('Ticket-execution prompt').getByText('Default')).toBeInTheDocument();
    expect(byCommand()).toHaveAccessibleName('By command Unsaved');
    await waitFor(() => expect(scheduled()).toHaveAccessibleName('Scheduled'));
    await user.click(scheduled());
    await shows(`${SCHEDULED_DEFAULT} More.`);
    expect(scheduledRegion().getByText('Customized')).toBeInTheDocument();
  });

  it('unsaved text survives a tab switch and sends nothing', async () => {
    track();
    const { user } = await renderRoute(PATH, { scenario: asAdmin() });
    await ready();
    await shows(defaultTemplateText);
    await user.type(editor(), ' one');
    await user.click(scheduled());
    await shows(SCHEDULED_DEFAULT);
    await user.type(editor(), ' two');
    await user.click(byCommand());
    await shows(`${defaultTemplateText} one`);
    await user.click(scheduled());
    await shows(`${SCHEDULED_DEFAULT} two`);
    expect(seen.some((s) => s.startsWith('POST ') || s.startsWith('PUT '))).toBe(false);
  });

  it('the mark follows the text in force', async () => {
    const { user } = await renderRoute(SCHEDULED, { scenario: asAdmin() });
    await ready();
    await shows(SCHEDULED_DEFAULT);
    expect(scheduled()).toHaveAccessibleName('Scheduled');
    await user.type(editor(), '!');
    expect(scheduled()).toHaveAccessibleName('Scheduled Unsaved');
    expect(byCommand()).toHaveAccessibleName('By command');
    await user.click(byCommand());
    await shows(defaultTemplateText);
    expect(scheduled()).toHaveAccessibleName('Scheduled Unsaved');
    await user.click(scheduled());
    await user.type(editor(), '{Backspace}');
    expect(scheduled()).toHaveAccessibleName('Scheduled');
    await user.type(editor(), '!');
    await user.click(save());
    await waitFor(() => expect(scheduled()).toHaveAccessibleName('Scheduled'));
    await shows(`${SCHEDULED_DEFAULT}!`);
    await user.type(editor(), '?');
    expect(scheduled()).toHaveAccessibleName('Scheduled Unsaved');
    await user.type(editor(), '{Backspace}');
    expect(scheduled()).toHaveAccessibleName('Scheduled');
    await user.type(editor(), '?');
    await user.click(screen.getByRole('button', { name: 'Restore default' }));
    const dialog = await screen.findByRole('dialog', { name: 'Restore the default prompt?' });
    await user.click(within(dialog).getByRole('button', { name: 'Restore default' }));
    await shows(SCHEDULED_DEFAULT);
    expect(scheduled()).toHaveAccessibleName('Scheduled');
  });

  it('the mark stays after a failed save on Scheduled, which keeps the text', async () => {
    const { user } = await renderRoute(SCHEDULED, { scenario: asAdmin('saveServerError') });
    await ready();
    await shows(SCHEDULED_DEFAULT);
    await user.type(editor(), ' More.');
    await user.click(save());
    expect(await screen.findByText('Could not save. Nothing was applied.')).toBeInTheDocument();
    expect(editor()).toHaveValue(`${SCHEDULED_DEFAULT} More.`);
    expect(scheduled()).toHaveAccessibleName('Scheduled Unsaved');
  });

  it("a 400 at /template on Scheduled shows the API's message under the field", async () => {
    server.use(
      http.post(LIST, () =>
        problemResponse({
          status: 400,
          title: 'Validation failed',
          type: 'validation',
          errors: [{ pointer: '/template', detail: 'The API says no.' }],
        }),
      ),
    );
    const { user } = await renderRoute(SCHEDULED, { scenario: asAdmin() });
    await ready();
    await shows(SCHEDULED_DEFAULT);
    await user.type(editor(), ' More.');
    await user.click(save());
    expect(await screen.findByText('The API says no.')).toBeInTheDocument();
    expect(editor()).toHaveValue(`${SCHEDULED_DEFAULT} More.`);
    expect(editor()).toHaveAttribute('aria-invalid', 'true');
  });

  it('Preview of Scheduled sends its purpose and saves nothing', async () => {
    track();
    const posted = bodiesOfPost('/api/platform/prompt-previews');
    const { user } = await renderRoute(SCHEDULED, { scenario: asAdmin() });
    await ready();
    await shows(SCHEDULED_DEFAULT);
    await user.click(screen.getByRole('button', { name: 'Preview' }));
    expect(await screen.findByLabelText('Rendered prompt')).toHaveTextContent('Repository: acme/widgets.');
    expect(posted).toEqual([{ purpose: 'schedule-execution', template: SCHEDULED_DEFAULT }]);
    expect(seen.some((s) => s === `POST ${LIST}` || s.startsWith('PUT '))).toBe(false);
  });

  it('a 403 replaces the page on ?type=schedule', async () => {
    server.use(http.get(LIST, () => problemResponse({ status: 403, title: 'Forbidden', type: 'forbidden' })));
    await renderRoute(SCHEDULED, { scenario: asAdmin() });
    expect(await screen.findByRole('heading', { name: "You don't have access" })).toBeInTheDocument();
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });
});
