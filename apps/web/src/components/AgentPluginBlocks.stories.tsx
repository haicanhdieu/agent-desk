import type { Meta, StoryObj } from '@storybook/react-vite';
import { setupPlugins } from '@/mocks';
import { AgentPluginBlocks } from './AgentPluginBlocks';

const claude = {
  kind: 'claude',
  label: 'Claude Code (default)',
  paths: ['.claude/settings.json'],
  plugins: setupPlugins.planned,
  tested: { text: 'Tested today 14:22: passed' },
};

const meta = {
  title: 'Components/AgentPluginBlocks',
  component: AgentPluginBlocks,
  args: {
    blocks: [
      claude,
      {
        kind: 'codex',
        label: 'Codex',
        paths: [],
        plugins: [],
        noConfig: { warn: true, addPath: '.codex/config.toml' },
        tested: { text: 'Not tested on this runner' },
      },
      {
        kind: 'opencode',
        label: 'OpenCode',
        paths: ['opencode.json'],
        plugins: [{ id: 'example-lint@npm', state: 'will_install' }],
        tested: { text: 'Tested today 14:22 on an older script: passed, 1 plugin failed', tone: 'warn' },
      },
    ],
  },
  decorators: [
    (S) => (
      <div style={{ width: 312 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof AgentPluginBlocks>;
export default meta;
type Story = StoryObj<typeof meta>;

/** One block per agent kind of the project. */
export const PerAgent: Story = {};
/** A list cut at the preview's limit says how many it leaves out. */
export const LongList: Story = { args: { blocks: [{ ...claude, more: 12 }] } };
/** No other agent has plugins, so a missing config is not a warning. */
export const NoPlugins: Story = {
  args: {
    blocks: [
      {
        kind: 'codex',
        label: 'Codex (default)',
        paths: [],
        plugins: [],
        noConfig: { warn: false, addPath: '.codex/config.toml' },
      },
    ],
  },
};
/** A config that could not be read, one with no preview, and one still loading its last test. */
export const ReadStates: Story = {
  args: {
    blocks: [
      { ...claude, plugins: [], error: 'Could not read .claude/settings.json from the repository.' },
      { kind: 'codex', label: 'Codex', paths: [], plugins: setupPlugins.result, fromTest: true },
      { kind: 'opencode', label: 'OpenCode', paths: [], plugins: [], loading: true },
    ],
  },
};
