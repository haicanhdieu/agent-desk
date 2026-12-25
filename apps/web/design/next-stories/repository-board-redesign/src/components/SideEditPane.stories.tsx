import type { Meta, StoryObj } from '@storybook/react-vite';
import { SideEditPane } from './SideEditPane';
import { boardPane, notSetUp, repositoryPane } from '../mocks/repositoryBoard';

const meta = {
  title: 'Next/repository-board-redesign/Components/SideEditPane',
  component: SideEditPane,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof SideEditPane>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Board: Story = { args: boardPane() };
export const Repository: Story = { args: repositoryPane() };
export const WebhookNotSetUp: Story = { args: boardPane({ trigger: notSetUp('polling') }) };
export const Saving: Story = { args: boardPane({ saving: true }) };
