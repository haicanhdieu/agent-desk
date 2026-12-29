import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { agentGuides, connectGuides, longGuide } from '../mocks/guides';
import { viewport } from '@/screens/viewports';
import { GuideDialog } from './GuideDialog';

const meta = {
  title: 'Next/plugin-user-guides/Components/GuideDialog',
  component: GuideDialog,
  parameters: { layout: 'fullscreen' },
  args: { name: 'GitHub', guide: connectGuides['github/app'] ?? '', onClose: fn() },
} satisfies Meta<typeof GuideDialog>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = { args: { name: 'Jira', guide: connectGuides['jira/api-token'] ?? '' } };
/** A plugin with two or more choices: the title names the choice. */
export const WithChoice: Story = {
  args: { choice: 'Personal access token', guide: connectGuides['github/pat'] ?? '' },
};
export const Loading: Story = { args: { load: () => new Promise(() => {}) } };
export const LoadError: Story = { args: { load: () => Promise.reject(new globalThis.Error('chunk failed')) } };
/** On a phone: the wide table and the long URL scroll or wrap inside the dialog. */
export const LongContent: Story = { args: { guide: longGuide }, globals: viewport(390, 844) };
/** The longest guide, with commands in code blocks. */
export const CodexSignInFile: Story = {
  args: { name: 'OpenAI Codex', choice: 'Sign-in file (auth.json)', guide: agentGuides['codex/auth_json'] ?? '' },
};
export const OpenCodeCredentialsFile: Story = {
  args: { name: 'OpenCode', choice: 'Credentials file', guide: agentGuides['opencode/auth_json'] ?? '' },
};
