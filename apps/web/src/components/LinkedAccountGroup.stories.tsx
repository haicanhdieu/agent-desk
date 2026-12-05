import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { linkedAccountShowcase } from '@/mocks/dto/linkedAccounts';
import { providerFixtures } from '@/mocks/dto/providers';
import { LinkedAccountGroup } from './LinkedAccountGroup';

const pick = (id: string) => {
  const found = providerFixtures.find((p) => p.id === id);
  if (!found) throw new Error(`no provider fixture ${id}`);
  return found;
};
const { githubPrimary, githubWork, jira, gitlabNeededBy } = linkedAccountShowcase;

const meta = {
  title: 'Components/LinkedAccountGroup',
  component: LinkedAccountGroup,
  args: { provider: pick('github'), accounts: [], neededBy: [], onLink: fn(), onUnlink: fn() },
  decorators: [
    (S) => (
      <div style={{ maxWidth: 760 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof LinkedAccountGroup>;
export default meta;
type Story = StoryObj<typeof meta>;

/** Nothing linked and no project asks for it. */
export const Empty: Story = {};
export const One: Story = { args: { accounts: [githubPrimary] } };
/** Several accounts at one provider are allowed. */
export const Several: Story = { args: { accounts: [githubPrimary, githubWork] } };
/** Not linked, and a project cannot start runs until the person links here. */
export const NeededBy: Story = { args: { provider: pick('gitlab'), neededBy: [...gitlabNeededBy] } };
/** The link is in flight: the button is busy. */
export const Linking: Story = { args: { provider: pick('gitlab'), neededBy: [...gitlabNeededBy], linking: true } };
/** The provider's plugin is gone: accounts can still be unlinked, none can be linked. */
export const Unavailable: Story = { args: { provider: pick('jira'), accounts: [jira], unavailable: true } };
