import type { ReactNode } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import {
  customTemplateText,
  defaultTemplateText,
  platformMenuFixture,
  scheduledCustomTemplateText,
  scheduledDefaultTemplateText,
  user,
} from '../mocks';
import {
  PlatformSystemPrompt as PlatformSystemPromptScreen,
  type PlatformSystemPromptProps,
} from './PlatformSystemPrompt';
import { platformScope } from '@/screens/platformShellFrame';
import { ShellFrame } from '@/screens/shellFrame';
import { viewport } from '@/screens/viewports';

const noop = () => undefined;

const meta = {
  title: 'Next/trigger-type-prompts/Screens/System prompt',
  parameters: { layout: 'fullscreen' },
  globals: viewport(1440, 900),
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

// The System prompt page is drawn without a current menu item until the navigation task adds it.
function Frame({ children, sideMenu = true }: { children: ReactNode; sideMenu?: boolean }) {
  return (
    <ShellFrame
      height={900}
      {...(sideMenu && { menuModel: platformMenuFixture })}
      menuMode={sideMenu ? undefined : 'none'}
      topBar={{ user, crumbs: [{ label: 'System prompt' }], org: platformScope() }}
    >
      {children}
    </ShellFrame>
  );
}

const editedText = `${customTemplateText}\nPost a short progress note on the ticket after each milestone.`;
const invalidText = 'Read the ticket and fix it. Arguments: {{repository}}';
const previewText = [
  'Work on https://github.com/acme/widgets/issues/7 in acme/widgets.',
  'The person asked: fix the flaky login test',
  'Keep the change small and report on the ticket when done.',
].join('\n');

const screen = (over: Partial<PlatformSystemPromptProps> = {}, sideMenu = true) => (
  <Frame sideMenu={sideMenu}>
    <PlatformSystemPromptScreen
      type="command"
      onTypeChange={noop}
      view="ready"
      tag="Default"
      text={defaultTemplateText}
      onTextChange={noop}
      saveState="idle"
      previewState={{ kind: 'none' }}
      restoreDialog={{ open: false, state: 'idle' }}
      onSave={noop}
      onPreview={noop}
      onRetry={noop}
      onRestoreOpen={noop}
      onRestoreConfirm={noop}
      onRestoreCancel={noop}
      {...over}
    />
  </Frame>
);

const custom = { tag: 'Customized', text: customTemplateText } as const;

export const PlatformSystemPrompt: Story = {
  name: 'System prompt, default',
  render: () => screen(),
};

export const PlatformSystemPromptCustomized: Story = {
  name: 'System prompt, customized',
  render: () => screen(custom),
};

export const PlatformSystemPromptDirty: Story = {
  name: 'System prompt, edited',
  render: () => screen({ ...custom, text: editedText, unsaved: { command: true } }),
};

export const PlatformSystemPromptInvalid: Story = {
  name: 'System prompt, missing placeholders',
  render: () => screen({ ...custom, text: invalidText, unsaved: { command: true } }),
};

export const PlatformSystemPromptSaving: Story = {
  name: 'System prompt, saving',
  render: () => screen({ ...custom, text: editedText, unsaved: { command: true }, saveState: 'saving' }),
};

export const PlatformSystemPromptSaveFailed: Story = {
  name: 'System prompt, save failed',
  render: () => screen({ ...custom, text: editedText, unsaved: { command: true }, saveState: 'failed' }),
};

export const PlatformSystemPromptSaved: Story = {
  name: 'System prompt, saved',
  render: () => screen({ ...custom, text: editedText, notice: { title: 'System prompt saved', onDismiss: noop } }),
};

export const PlatformSystemPromptPreview: Story = {
  name: 'System prompt, preview shown',
  render: () => screen({ ...custom, previewState: { kind: 'ready', text: previewText } }),
};

export const PlatformSystemPromptPreviewing: Story = {
  name: 'System prompt, previewing',
  render: () => screen({ ...custom, previewState: { kind: 'loading' } }),
};

export const PlatformSystemPromptPreviewError: Story = {
  name: 'System prompt, preview failed',
  render: () => screen({ ...custom, previewState: { kind: 'error' } }),
};

export const PlatformSystemPromptPreviewInvalid: Story = {
  name: 'System prompt, preview of invalid text',
  render: () => screen({ ...custom, text: invalidText, unsaved: { command: true } }),
};

export const PlatformSystemPromptLoading: Story = {
  name: 'System prompt, loading',
  render: () => screen({ view: 'loading' }),
};

export const PlatformSystemPromptError: Story = {
  name: 'System prompt, error',
  render: () => screen({ view: 'error', requestId: 'req_01JDA2C8R5HN' }),
};

export const PlatformSystemPromptForbidden: Story = {
  name: 'System prompt, forbidden',
  render: () => screen({ view: 'forbidden' }, false),
};

export const PlatformSystemPromptRestoreConfirm: Story = {
  name: 'System prompt, restore confirmation',
  render: () => screen({ ...custom, restoreDialog: { open: true, state: 'idle' } }),
};

export const PlatformSystemPromptRestoreRestoring: Story = {
  name: 'System prompt, restoring',
  render: () => screen({ ...custom, restoreDialog: { open: true, state: 'restoring' } }),
};

export const PlatformSystemPromptRestoreError: Story = {
  name: 'System prompt, restore failed',
  render: () => screen({ ...custom, restoreDialog: { open: true, state: 'error' } }),
};

export const PlatformSystemPromptRestored: Story = {
  name: 'System prompt, default restored',
  render: () => screen({ notice: { title: 'Default prompt restored', onDismiss: noop } }),
};

export const PlatformSystemPromptBlank: Story = {
  name: 'System prompt, blank',
  render: () => screen({ ...custom, text: '', unsaved: { command: true } }),
};

export const PlatformSystemPromptTooLong: Story = {
  name: 'System prompt, too long',
  render: () => screen({ ...custom, text: `${customTemplateText}\n${'x'.repeat(8000)}`, unsaved: { command: true } }),
};

export const PlatformSystemPromptUnsavedOtherTab: Story = {
  name: 'System prompt, unsaved text on the other tab',
  render: () => screen({ unsaved: { schedule: true } }),
};

export const PlatformSystemPromptUnsavedBothTabs: Story = {
  name: 'System prompt, unsaved text on both tabs',
  render: () => screen({ ...custom, text: editedText, unsaved: { command: true, schedule: true } }),
};

const scheduled = (over: Partial<PlatformSystemPromptProps> = {}) =>
  screen({ type: 'schedule', text: scheduledDefaultTemplateText, ...over });
const scheduledCustom = { tag: 'Customized', text: scheduledCustomTemplateText } as const;
const scheduledEdited = `${scheduledCustomTemplateText}\nKeep each change small.`;

export const ScheduledPromptDefault: Story = {
  name: 'Scheduled prompt, default',
  render: () => scheduled(),
};

export const ScheduledPromptCustomized: Story = {
  name: 'Scheduled prompt, customized',
  render: () => scheduled(scheduledCustom),
};

export const ScheduledPromptMissing: Story = {
  name: 'Scheduled prompt, missing placeholder',
  render: () => scheduled({ ...scheduledCustom, text: 'Update the wiki pages.', unsaved: { schedule: true } }),
};

export const ScheduledPromptNotAllowed: Story = {
  name: 'Scheduled prompt, placeholders not allowed',
  render: () =>
    scheduled({
      ...scheduledCustom,
      text: 'Work on {{ticket_url}} in {{repository}}. The person asked: {{user_args}}',
      unsaved: { schedule: true },
    }),
};

export const ScheduledPromptSaving: Story = {
  name: 'Scheduled prompt, saving',
  render: () =>
    scheduled({ ...scheduledCustom, text: scheduledEdited, saveState: 'saving', unsaved: { schedule: true } }),
};

export const ScheduledPromptSaveFailed: Story = {
  name: 'Scheduled prompt, save failed',
  render: () =>
    scheduled({ ...scheduledCustom, text: scheduledEdited, saveState: 'failed', unsaved: { schedule: true } }),
};

export const ScheduledPromptSaved: Story = {
  name: 'Scheduled prompt, saved',
  render: () => scheduled({ ...scheduledCustom, notice: { title: 'System prompt saved', onDismiss: noop } }),
};

export const ScheduledPromptPreview: Story = {
  name: 'Scheduled prompt, preview shown',
  render: () =>
    scheduled({
      previewState: { kind: 'ready', text: scheduledDefaultTemplateText.replace('{{repository}}', 'acme/widgets') },
    }),
};

export const ScheduledPromptLoading: Story = {
  name: 'Scheduled prompt, loading',
  render: () => scheduled({ view: 'loading' }),
};

export const ScheduledPromptError: Story = {
  name: 'Scheduled prompt, error',
  render: () => scheduled({ view: 'error', requestId: 'req_01JDA2C8R5HN' }),
};
