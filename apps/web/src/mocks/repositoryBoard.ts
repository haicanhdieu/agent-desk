// Fixtures of the "Repository and board" page: a GitHub repository on Webhook and a Jira board on Polling.
import type { SideBlockProps } from '@/components/SideBlock';
import type { SideEditPaneProps } from '@/components/SideEditPane';
import type { RepositoryBoardProps, RepositoryBoardStatus } from '@/screens/RepositoryBoard';
import { projectConnectionItems } from '@/mocks/dto/connections';
import { providerFixtures } from '@/mocks/dto/providers';
import { repositoryBoardCopy as copy } from '@/mocks/connection';

const noop = () => undefined;
const connectionsHref = '/o/harbor/p/invoicer/connections';
const runsHref = '/o/harbor/p/invoicer/runs';
const ignoredHref = `${runsHref}?tab=ignored`;
const docsHref = 'https://docs.example.com/webhooks';

export const repositoryBlock = (over: Partial<SideBlockProps> = {}): SideBlockProps => ({
  title: copy.code.title,
  description: copy.code.description,
  choice: { name: 'harbor-labs/invoicer-api', provider: 'GitHub', account: 'harbor-labs', health: 'working' },
  trigger: {
    label: copy.triggerLabel('issue and pull request comments'),
    mode: copy.webhook,
    activity: 'Last comment 3 hours ago',
  },
  onEdit: noop,
  ...over,
});

export const boardBlock = (over: Partial<SideBlockProps> = {}): SideBlockProps => ({
  title: copy.board.title,
  description: copy.board.description,
  choice: { name: 'Acme product board', provider: 'Jira', account: 'acme.atlassian.net', health: 'working' },
  trigger: {
    label: copy.triggerLabel('ticket comments'),
    mode: copy.polling('10 min'),
    activity: 'Last checked 2 min ago · next in 8 min',
    checkNow: { label: copy.checkNow, onClick: noop },
  },
  onEdit: noop,
  ...over,
});

export const status = (text: string, tone: RepositoryBoardStatus['tone'] = 'warn'): RepositoryBoardStatus => ({
  text,
  tone,
  ignoredHref,
});

export const page = (over: Partial<RepositoryBoardProps> = {}): RepositoryBoardProps => ({
  status: status(copy.status.working, 'ok'),
  repository: repositoryBlock(),
  board: boardBlock(),
  ...over,
});

/** A block with nothing chosen: what it is for and the one thing to do. */
export const emptyBlock = (side: 'code' | 'board', text: string, label: string, href?: string): SideBlockProps => ({
  title: copy[side].title,
  description: copy[side].description,
  empty: { text, action: { label, primary: true, ...(href ? { href } : { onClick: noop }) } },
});

export const action = (label: string, primary = false) => ({ label, primary, onClick: noop });
export const link = (label: string, primary = false) => ({ label, primary, href: connectionsHref });
export { connectionsHref, runsHref, docsHref };

const { githubBoth: github, jiraBoardOnly: jira } = projectConnectionItems;

const boards = [
  { path: 'ACME', label: 'Acme product board' },
  { path: 'BILL', label: 'Billing requests' },
];
export const manyBoards = [
  ...boards,
  ...['Design', 'Docs', 'Infra', 'Mobile', 'Payments', 'Platform', 'Support', 'Web'].map((n) => ({
    path: n.toUpperCase(),
    label: `${n} board`,
  })),
];
const repositories = [
  { path: 'harbor-labs/invoicer-api', label: 'harbor-labs/invoicer-api' },
  { path: 'harbor-labs/invoicer-web', label: 'harbor-labs/invoicer-web' },
];

export const boardPicker = (over: Partial<SideEditPaneProps['picker']> = {}): SideEditPaneProps['picker'] => ({
  side: 'board',
  connectionLabel: copy.pane.connection,
  connections: [github, jira],
  providers: providerFixtures,
  value: { connectionId: jira.id, path: 'ACME' },
  items: { state: 'ready', list: boards },
  onConnectionChange: noop,
  onPathChange: noop,
  ...over,
});

export const boardPane = (over: Partial<SideEditPaneProps> = {}): SideEditPaneProps => ({
  side: 'board',
  connectionsHref,
  picker: boardPicker(),
  trigger: { mode: 'polling', interval: '10 min', provider: 'Jira', onChange: noop },
  onSave: noop,
  onClose: noop,
  onRemove: noop,
  canSave: true,
  ...over,
});

export const repositoryPane = (over: Partial<SideEditPaneProps> = {}): SideEditPaneProps =>
  boardPane({
    side: 'code',
    picker: boardPicker({
      side: 'code',
      value: { connectionId: github.id, path: 'harbor-labs/invoicer-api' },
      items: { state: 'ready', list: repositories },
    }),
    trigger: { mode: 'webhook', interval: '10 min', provider: 'GitHub', onChange: noop },
    ...over,
  });

/** Webhook chosen or offered, but not set up for the provider yet. */
export const notSetUp = (mode: 'webhook' | 'polling', provider = 'Jira'): SideEditPaneProps['trigger'] => ({
  mode,
  interval: '10 min',
  provider,
  webhookReady: { ready: false, reason: 'not_configured' },
  onSetUpWebhook: noop,
  guide: { href: docsHref },
  onChange: noop,
});
