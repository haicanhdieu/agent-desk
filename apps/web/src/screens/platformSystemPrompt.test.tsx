import { useState } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { PROMPT_TEMPLATE_MAX_CHARS, templateProblem } from '@agentdesk/contracts';
import { defaultTemplateText } from '@/mocks';
import { PlatformSystemPrompt, type PlatformSystemPromptProps } from './PlatformSystemPrompt';

const handlers = () => ({
  onTypeChange: vi.fn(),
  onTextChange: vi.fn(),
  onSave: vi.fn(),
  onPreview: vi.fn(),
  onRetry: vi.fn(),
  onRestoreOpen: vi.fn(),
  onRestoreConfirm: vi.fn(),
  onRestoreCancel: vi.fn(),
});

const base = (over: Partial<PlatformSystemPromptProps> = {}): PlatformSystemPromptProps => ({
  type: 'command',
  view: 'ready',
  tag: 'Default',
  text: defaultTemplateText,
  saveState: 'idle',
  previewState: { kind: 'none' },
  restoreDialog: { open: false, state: 'idle' },
  ...handlers(),
  ...over,
});

const editor = () => screen.getByRole('textbox', { name: 'System prompt template' });

function Controlled({ initial }: { initial: string }) {
  const [text, setText] = useState(initial);
  return <PlatformSystemPrompt {...base({ text, onTextChange: setText })} />;
}

describe('PlatformSystemPrompt', () => {
  it('shows the missing placeholders, marks the editor invalid and disables Save for an incomplete template', () => {
    render(<PlatformSystemPrompt {...base({ text: 'Fix it: {{repository}}' })} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Missing required placeholders: {{ticket_url}}, {{user_args}}');
    expect(editor()).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('does not ask for a preview of an invalid template', async () => {
    const props = base({ text: 'Fix it: {{repository}}' });
    render(<PlatformSystemPrompt {...props} />);
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(props.onPreview).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('Rendered prompt')).not.toBeInTheDocument();
  });

  it('asks for a preview of a valid template', async () => {
    const props = base();
    render(<PlatformSystemPrompt {...props} />);
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(props.onPreview).toHaveBeenCalledOnce();
  });

  it('inserts a placeholder at the caret and returns focus to the editor', async () => {
    render(<Controlled initial="AB" />);
    const box = editor();
    await userEvent.click(box);
    (box as HTMLTextAreaElement).setSelectionRange(1, 1);
    await userEvent.click(screen.getByRole('button', { name: 'Insert {{repository}}' }));
    expect(editor()).toHaveValue('A{{repository}}B');
    expect(editor()).toHaveFocus();
  });

  it('counts characters and reports a blank template', () => {
    render(<PlatformSystemPrompt {...base({ text: '' })} />);
    expect(screen.getByText(/^0 of 8000 characters\./)).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('The template must not be blank.');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('reports a template over the limit', () => {
    const long = `{{ticket_url}} {{repository}} {{user_args}}${'x'.repeat(PROMPT_TEMPLATE_MAX_CHARS)}`;
    render(<PlatformSystemPrompt {...base({ text: long })} />);
    expect(screen.getByText(`${long.length} of 8000 characters.`, { exact: false })).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(`at most ${PROMPT_TEMPLATE_MAX_CHARS} characters`);
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('warns that the template is stored in the database', () => {
    render(<PlatformSystemPrompt {...base()} />);
    expect(
      screen.getByText(
        `${defaultTemplateText.length} of 8000 characters. Do not put secrets in the template: it is stored in the database.`,
      ),
    ).toBeInTheDocument();
  });

  it('enables Save for a valid template and reports the click', async () => {
    const props = base();
    render(<PlatformSystemPrompt {...props} />);
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toBeEnabled();
    await userEvent.click(save);
    expect(props.onSave).toHaveBeenCalledOnce();
  });

  it('shows Saving while the save runs and locks the other actions', () => {
    render(<PlatformSystemPrompt {...base({ saveState: 'saving' })} />);
    const saving = screen.getByRole('button', { name: 'Saving…' });
    expect(saving).toBeDisabled();
    expect(saving).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('button', { name: 'Preview' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Restore default' })).toBeDisabled();
    expect(editor()).toHaveAttribute('readonly');
  });

  it('keeps the text and shows a banner when the save failed', () => {
    render(<PlatformSystemPrompt {...base({ saveState: 'failed', text: `${defaultTemplateText}\nMore.` })} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Could not save. Nothing was applied.');
    expect(editor()).toHaveValue(`${defaultTemplateText}\nMore.`);
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('shows a busy skeleton while loading', () => {
    render(<PlatformSystemPrompt {...base({ view: 'loading' })} />);
    expect(screen.getByRole('status', { name: 'System prompt, loading' })).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('shows the request id and Retry when the load failed', async () => {
    const props = base({ view: 'error', requestId: 'req_01JDA2C8R5HN' });
    render(<PlatformSystemPrompt {...props} />);
    expect(screen.getByText(/req_01JDA2C8R5HN/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(props.onRetry).toHaveBeenCalledOnce();
  });

  it('tells a user without the permission that they have no access', () => {
    render(<PlatformSystemPrompt {...base({ view: 'forbidden' })} />);
    expect(screen.getByRole('heading', { name: "You don't have access" })).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('shows the rendered preview in a pre element', () => {
    render(<PlatformSystemPrompt {...base({ previewState: { kind: 'ready', text: 'Ticket: https://x/7' } })} />);
    const pre = screen.getByLabelText('Rendered prompt');
    expect(pre.tagName).toBe('PRE');
    expect(pre).toHaveTextContent('Ticket: https://x/7');
  });

  it('labels the Preview button Previewing while the preview renders', () => {
    render(<PlatformSystemPrompt {...base({ previewState: { kind: 'loading' } })} />);
    const button = screen.getByRole('button', { name: 'Previewing…' });
    expect(button).toBeDisabled();
    expect(screen.getByRole('status', { name: 'Rendering preview' })).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('says the preview failed and leaves the text alone', () => {
    render(<PlatformSystemPrompt {...base({ previewState: { kind: 'error' } })} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Could not render the preview. Your text is untouched.');
    expect(editor()).toHaveValue(defaultTemplateText);
  });

  it('tags the template Customized and opens the restore dialog', async () => {
    const props = base({ tag: 'Customized' });
    render(<PlatformSystemPrompt {...props} />);
    expect(screen.getByText('Customized')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Restore default' }));
    expect(props.onRestoreOpen).toHaveBeenCalledOnce();
  });

  it('shows the restore confirmation dialog when open', async () => {
    const props = base({ restoreDialog: { open: true, state: 'idle' } });
    render(<PlatformSystemPrompt {...props} />);
    expect(screen.getByRole('dialog', { name: 'Restore the default prompt?' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(props.onRestoreCancel).toHaveBeenCalledOnce();
  });

  it('shows a notice toast and reports its dismissal', async () => {
    const onDismiss = vi.fn();
    render(<PlatformSystemPrompt {...base({ notice: { title: 'System prompt saved', onDismiss } })} />);
    expect(screen.getByText('System prompt saved')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss notification' }));
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it.each([
    ['blank', ''],
    ['8001 characters', 'x'.repeat(PROMPT_TEMPLATE_MAX_CHARS + 1)],
    ['no repository', 'Run the schedule.'],
    ['ticket URL not offered', '{{repository}} {{ticket_url}}'],
    ['missing before not offered', '{{ticket_url}} {{user_args}}'],
  ])('Scheduled: %s', async (_name, text) => {
    const props = base({ type: 'schedule', text });
    render(<PlatformSystemPrompt {...props} />);
    const problem = templateProblem('schedule-execution', text);
    expect(problem).toBeDefined();
    expect(screen.getByRole('alert').textContent).toBe(problem);
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(editor()).toHaveFocus();
    expect(props.onPreview).not.toHaveBeenCalled();
  });

  it.each([
    [
      'schedule',
      'Scheduled-run prompt',
      'The instructions every new scheduled run starts with, including Run now. Runs already started keep the prompt they were created with.',
      'Agent Desk fills this in for each run. It is required.',
      1,
    ],
    [
      'command',
      'Ticket-execution prompt',
      'The instructions every new ticket run starts with. Runs already started keep the prompt they were created with.',
      'Agent Desk fills these in for each run. All three are required.',
      3,
    ],
  ] as const)('names the %s prompt, its lead and its placeholders', (type, title, lead, help, rows) => {
    render(<PlatformSystemPrompt {...base({ type })} />);
    expect(within(screen.getByRole('region', { name: title })).getByText(lead)).toBeInTheDocument();
    const placeholders = within(screen.getByRole('region', { name: 'Placeholders' }));
    expect(placeholders.getByText(help)).toBeInTheDocument();
    expect(placeholders.getAllByRole('listitem')).toHaveLength(rows);
  });

  it('marks the Scheduled tab Unsaved and reports the tab pressed', async () => {
    const props = base({ unsaved: { schedule: true } });
    render(<PlatformSystemPrompt {...props} />);
    expect(screen.getByRole('tab', { name: 'By command' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: 'Scheduled Unsaved' }));
    expect(props.onTypeChange).toHaveBeenCalledExactlyOnceWith('schedule');
  });

  it.each(['loading', 'error'] as const)('keeps the Scheduled and By command tabs in the %s state', (view) => {
    render(<PlatformSystemPrompt {...base({ view })} />);
    expect(screen.getByRole('tab', { name: 'By command' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Scheduled' })).toBeInTheDocument();
  });

  it('shows no Scheduled or By command tab to a user without access', () => {
    render(<PlatformSystemPrompt {...base({ view: 'forbidden' })} />);
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
  });
});
