import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { providerFixtures } from '@/mocks/dto/providers';
import styles from './ProviderCard.module.css';
import { ProviderCard } from './ProviderCard';

const [github, , jira] = providerFixtures;
if (!github || !jira) throw new Error('provider fixtures lost GitHub or Jira');

const meta = {
  title: 'Components/ProviderCard',
  component: ProviderCard,
  args: { provider: github, canConnect: true, connecting: false, onConnect: fn() },
  decorators: [
    (S) => (
      <ul className={styles.grid} style={{ maxWidth: 320 }}>
        <S />
      </ul>
    ),
  ],
} satisfies Meta<typeof ProviderCard>;
export default meta;
type Story = StoryObj<typeof meta>;

export const CodeAndBoard: Story = {};
export const BoardOnly: Story = { args: { provider: jira } };
export const Connecting: Story = { args: { connecting: true } };
/** A viewer who may not connect tools sees what is available, without the button. */
export const ReadOnly: Story = { args: { canConnect: false } };
