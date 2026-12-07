import type { Meta, StoryObj } from '@storybook/react-vite';
import type { SkillLinksResponse } from '@agentdesk/contracts';
import { SkillLinksPanel } from './SkillLinksPanel';

const linked = {
  agentId: 'a1',
  name: 'Claude',
  provider: 'claude',
  folder: '.claude/skills',
  state: 'linked' as const,
  linked: ['code-build', 'code-review'],
  missing: [],
  conflicts: [],
};
const missing = {
  agentId: 'a2',
  name: 'Codex',
  provider: 'codex',
  folder: '.agents/skills',
  state: 'missing' as const,
  linked: ['code-build'],
  missing: ['code-review'],
  conflicts: [],
};
const conflict = {
  agentId: 'a3',
  name: 'OpenCode',
  provider: 'opencode',
  folder: '.opencode/skills',
  state: 'conflict' as const,
  linked: [],
  missing: ['code-review'],
  conflicts: ['.opencode/skills/code-build'],
};
const links = (agents: SkillLinksResponse['agents']): SkillLinksResponse => ({ skillCount: 2, agents });

const meta = {
  title: 'Components/SkillLinksPanel',
  component: SkillLinksPanel,
  args: { links: links([linked, missing]), onCreate: () => {}, onRetry: () => {} },
  decorators: [
    (S) => (
      <div style={{ maxWidth: 720 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof SkillLinksPanel>;
export default meta;
type Story = StoryObj<typeof meta>;

export const MissingLinks: Story = {};
export const AllLinked: Story = { args: { links: links([linked]) } };
export const Conflict: Story = { args: { links: links([linked, conflict]) } };
export const Creating: Story = { args: { creatingAgentId: 'a2' } };
export const Loading: Story = { args: { links: undefined, loading: true } };
export const Failed: Story = { args: { links: undefined, failed: true } };
/** No shared skills: nothing to link, so nothing is drawn. */
export const NoSharedSkills: Story = { args: { links: { skillCount: 0, agents: [linked] } } };
export const Created: Story = {
  args: {
    result: {
      agentId: 'a2',
      response: {
        change: { kind: 'commit', commitSha: 'abc123', targetBranch: 'main' },
        created: ['.agents/skills/code-review'],
        conflicts: [],
      },
    },
  },
};
export const PendingReview: Story = {
  args: {
    result: {
      agentId: 'a2',
      response: {
        change: {
          kind: 'change_request',
          sourceBranch: 'agent-desk/skill-link-code-review',
          targetBranch: 'main',
          url: 'https://example.test/pull/1',
          id: '1',
        },
        created: ['.agents/skills/code-review'],
        conflicts: [],
      },
    },
  },
};
export const PartialWithConflict: Story = {
  args: {
    links: links([linked, conflict]),
    result: {
      agentId: 'a3',
      response: {
        change: { kind: 'commit', commitSha: 'abc123', targetBranch: 'main' },
        created: ['.opencode/skills/code-review'],
        conflicts: ['.opencode/skills/code-build'],
      },
    },
  },
};
