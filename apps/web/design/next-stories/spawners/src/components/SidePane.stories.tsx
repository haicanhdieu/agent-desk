import type { Meta, StoryObj } from '@storybook/react-vite';
import { Button } from '@/ds';
import { SidePane } from './SidePane';
import { ruleAgentOptions } from '../mocks';
import { RuleEnabledSwitch, RuleForm } from './RuleForm';

const meta = {
  title: 'Next/spawners/Components/SidePane',
  component: SidePane,
  parameters: { layout: 'fullscreen' },
  decorators: [
    (S) => (
      <div style={{ display: 'flex', justifyContent: 'flex-end', height: 640 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof SidePane>;
export default meta;
type Story = StoryObj<typeof meta>;

export const EditRule: Story = {
  args: {
    title: 'Edit spawner',
    onClose: () => {},
    children: (
      <RuleForm
        value={{
          command: 'code-review',
          target: 'pr',
          labels: [],
          skill: 'code-review',
          agentId: 'agent-claude',
          agentLabel: 'Claude',
          enabled: true,
        }}
        skills={['code-build', 'code-review']}
        agents={ruleAgentOptions}
        agentLocked
        onChange={() => {}}
      />
    ),
    footer: (
      <div style={{ display: 'flex', gap: 8 }}>
        <Button variant="danger" icon="trash">
          Delete spawner
        </Button>
        <span style={{ flex: 1 }} />
        <Button variant="ghost">Cancel</Button>
        <Button variant="primary">Save changes</Button>
      </div>
    ),
  },
};
export const Narrow: Story = {
  args: { title: 'Details', width: 360, onClose: () => {}, children: <p className="muted">Content</p> },
};
/** Header actions before Close: the spawner pane's On/Off switch. */
export const WithHeaderActions: Story = {
  args: {
    title: 'Edit spawner',
    onClose: () => {},
    actions: <RuleEnabledSwitch checked onChange={() => {}} />,
    children: <p className="muted">Content</p>,
  },
};
/** The switch turned Off in the draft: it saves with the form (BR-16). */
export const WithHeaderActionsOff: Story = {
  args: { ...WithHeaderActions.args, actions: <RuleEnabledSwitch checked={false} onChange={() => {}} /> },
};
