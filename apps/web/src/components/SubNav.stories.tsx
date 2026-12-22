import type { Meta, StoryObj } from '@storybook/react-vite';
import { SubNav } from './SubNav';

const meta = { title: 'Components/SubNav', component: SubNav } satisfies Meta<typeof SubNav>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: {
    'aria-label': 'Desk',
    groups: [
      {
        heading: 'Desk',
        items: [
          { label: 'Skills', href: '#', icon: 'skill-file', active: true },
          { label: 'Routing rules', href: '#', icon: 'rule' },
          { label: 'Agent & settings', href: '#', icon: 'bot' },
        ],
      },
      { heading: 'Repository', content: <span className="mono">invoicer-api</span> },
    ],
  },
};

const groups = [
  {
    heading: 'Desk',
    items: [
      { label: 'Runs', href: '#', icon: 'runs' as const, active: true, badge: 3 },
      { label: 'Routing rules', href: '#', icon: 'rule' as const },
    ],
  },
];

export const WithBadge: Story = { args: { 'aria-label': 'Desk', groups } };
export const WithBackLink: Story = {
  args: { 'aria-label': 'Desk', groups, back: { label: 'All projects', href: '#' }, onToggleCollapsed: () => {} },
};
export const WithHeaderAndFooter: Story = {
  args: { 'aria-label': 'Desk', groups, header: <strong>invoicer-api</strong>, footer: <span>v1.2</span> },
};
export const Loading: Story = {
  args: { 'aria-label': 'Desk', groups, state: 'loading', back: { label: 'All projects', href: '#' } },
};
export const ErrorState: Story = { args: { 'aria-label': 'Desk', groups, state: 'error', onRetry: () => {} } };
export const Collapsed: Story = {
  args: { 'aria-label': 'Desk', groups, collapsed: true, onToggleCollapsed: () => {} },
};

/** Setup state is a marker on the item that fixes it: one icon, its text as the tooltip, its label read aloud. */
export const WithMarkers: Story = {
  args: {
    'aria-label': 'Project menu',
    groups: [
      {
        heading: 'Configure',
        items: [
          {
            label: 'Connections',
            href: '#',
            icon: 'key',
            marker: { tone: 'warn', text: 'Needs reconnect', label: 'A connection needs reconnecting' },
          },
          {
            label: 'Repository and board',
            href: '#',
            icon: 'branch',
            marker: { tone: 'warn', text: 'Not chosen', label: 'Board not chosen' },
          },
          {
            label: 'Runners',
            href: '#',
            icon: 'terminal',
            marker: { tone: 'err', text: 'Check setup', label: 'The last setup test of runner Default failed' },
          },
          { label: 'Skills', href: '#', icon: 'skill-file' },
        ],
      },
    ],
  },
};

/** A destructive destination in its own last group, in the danger tone; also when it is the current page. */
export const DangerItem: Story = {
  args: {
    'aria-label': 'Project menu',
    groups: [
      { items: [{ label: 'Runs', href: '#', icon: 'runs' }] },
      { heading: 'Danger zone', items: [{ label: 'Delete project', href: '#', icon: 'warning', tone: 'danger' }] },
    ],
  },
};
export const DangerItemActive: Story = {
  args: {
    'aria-label': 'Project menu',
    groups: [
      {
        heading: 'Danger zone',
        items: [{ label: 'Delete project', href: '#', icon: 'warning', tone: 'danger', active: true }],
      },
    ],
  },
};
