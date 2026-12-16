import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { providerFixtures } from '@/mocks/dto/providers';
import { ConnectorPicker } from './ConnectorPicker';

const [github, ...others] = providerFixtures.slice(0, 5);
if (!github) throw new Error('provider fixtures lost GitHub');
const plugins = [github, ...others];

const meta = {
  title: 'Next/merge-agents-into-connectors/Components/ConnectorPicker',
  component: ConnectorPicker,
  args: { providers: plugins, onChange: fn() },
  decorators: [
    (S) => (
      <div style={{ maxWidth: 520 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof ConnectorPicker>;
export default meta;
type Story = StoryObj<typeof meta>;

/** Every installed plugin: GitHub, GitLab, Jira and Trello draw their logos, the fake plugin draws initials. */
export const Default: Story = {};
export const Selected: Story = { args: { value: 'jira' } };
/** No plugin is installed on this deployment. */
export const NoneInstalled: Story = { args: { providers: [] } };
/** A long plugin name wraps and keeps the chips in the card. */
export const LongName: Story = {
  args: {
    providers: [
      {
        ...github,
        id: 'long-name',
        displayName: 'Harbor Labs Internal Engineering Tickets And Source Hosting',
      },
      ...others,
    ],
  },
};
