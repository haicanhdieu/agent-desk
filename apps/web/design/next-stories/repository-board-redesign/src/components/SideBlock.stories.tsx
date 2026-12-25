import type { Meta, StoryObj } from '@storybook/react-vite';
import { SideBlock } from './SideBlock';
import { action, boardBlock, emptyBlock, repositoryBlock } from '../mocks/repositoryBoard';
import { repositoryBoardCopy as copy } from '../mocks/connection';

const meta = { title: 'Next/repository-board-redesign/Components/SideBlock', component: SideBlock } satisfies Meta<typeof SideBlock>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Working: Story = { args: repositoryBlock() };
export const Polling: Story = { args: boardBlock() };
export const Empty: Story = { args: emptyBlock('board', copy.board.optional, copy.board.choose) };
export const Problem: Story = {
  args: boardBlock({
    problems: [{ tone: 'warn', text: copy.noLongerAccepts('Jira'), actions: [action(copy.reconnect, true)] }],
  }),
};
export const ViewOnly: Story = { args: repositoryBlock({ onEdit: undefined }) };
export const Loading: Story = { args: { ...repositoryBlock(), state: 'loading' } };
