import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn, userEvent, within } from 'storybook/test';
import { SearchInput } from '@/ds';
import { CardSelect } from './CardSelect';

const meta = {
  title: 'Components/CardSelect',
  component: CardSelect<string>,
  args: {
    label: 'Repository',
    value: 'api',
    options: [
      { value: 'api', title: 'harbor-labs/invoicer-api', description: 'The API service.' },
      { value: 'web', title: 'harbor-labs/invoicer-web', description: 'The web app.' },
      { value: 'old', title: 'harbor-labs/invoicer-legacy', disabled: true },
    ],
    placeholder: 'Choose a repository',
    onChange: fn(),
  },
  decorators: [
    (S) => (
      <div style={{ maxWidth: 560, minHeight: 320 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof CardSelect<string>>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Closed: Story = {};
export const NothingPicked: Story = { args: { value: null } };
export const Disabled: Story = { args: { disabled: true } };
export const LongText: Story = {
  args: { options: [{ value: 'api', title: 'harbor-labs/a-repository-with-a-very-long-name'.repeat(3) }] },
};
export const Open: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: /^Repository/ }));
  },
};
export const NoMatch: Story = {
  args: { value: null, options: [], emptyText: 'Nothing matches your search.' },
  play: Open.play,
};
/** A long list: the search box sits above the cards, and the label is already on screen elsewhere. */
export const WithSearch: Story = {
  args: {
    hideLabel: true,
    header: <SearchInput aria-label="Search repositories" placeholder="Search repositories" />,
  },
  play: Open.play,
};
