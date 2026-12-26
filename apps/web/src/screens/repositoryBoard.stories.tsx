import type { Meta, StoryObj } from '@storybook/react-vite';
import { DeskAgent } from '@/screens/DeskAgent';
import type { RepositoryBoardProps } from '@/screens/RepositoryBoard';
import { ProjectShellFrame } from '@/screens/projectShellFrame';
import { viewport } from '@/screens/viewports';
import { deskFrame, runnerSetupWarnings } from '@/mocks';
import { repositoryBoardCopy as copy } from '@/mocks/connection';
import {
  action,
  boardBlock,
  boardPane,
  boardPicker,
  connectionsHref,
  emptyBlock,
  link,
  manyBoards,
  notSetUp,
  page,
  repositoryBlock,
  repositoryPane,
  runsHref,
  status,
} from '@/mocks/repositoryBoard';

const meta = { title: 'Screens/RepositoryBoard', parameters: { layout: 'fullscreen' } } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

const noop = () => undefined;
const limits = {
  timeoutMinutes: 60,
  pausedKeepMinutes: 1440,
  doneKeepMinutes: 1440,
  idleEndSeconds: 300,
  autoRequeue: false,
  keptDoneSessionsMax: 10,
  maxConcurrent: 2,
  maxRunsPerTicket: 5,
  autoResumeMax: 3,
};

const wide = (
  name: string,
  repositoryBoard: RepositoryBoardProps,
  warning?: (typeof runnerSetupWarnings)['failed'],
): Story => ({
  name,
  globals: viewport(1440, 900),
  render: () => (
    <ProjectShellFrame page="connections" fill crumbs={[{ label: 'Repository and board' }]}>
      <DeskAgent
        frame={{ ...deskFrame, ...(warning && { warning }) }}
        limits={limits}
        tab="github"
        repositoryBoard={repositoryBoard}
      />
    </ProjectShellFrame>
  ),
});
const phone = (story: Story): Story => ({ ...story, name: `${story.name}, phone`, globals: viewport(390, 844) });

const reconnectRepo = repositoryBlock({
  choice: { name: 'harbor-labs/invoicer-api', provider: 'GitHub', account: 'harbor-labs', health: 'needs_reconnect' },
  problems: [{ tone: 'warn', text: copy.noLongerAccepts('GitHub'), actions: [link(copy.reconnect, true)] }],
});
const reconnectBoard = boardBlock({
  choice: { name: 'Acme product board', provider: 'Jira', account: 'acme.atlassian.net', health: 'needs_reconnect' },
  problems: [{ tone: 'warn', text: copy.noLongerAccepts('Jira'), actions: [link(copy.reconnect, true)] }],
});
const boardProblem = (text: string, ...actions: ReturnType<typeof action>[]) =>
  boardBlock({ problems: [{ tone: 'warn', text, actions }] });
const trigger = (side: 'code' | 'board', label: string, mode: string, activity?: string) => ({
  label: copy.triggerLabel(label),
  mode,
  ...(activity && { activity }),
  ...(mode !== copy.webhook && side === 'board' && { checkNow: { label: copy.checkNow, onClick: noop } }),
});

export const AllGood: Story = wide('Working: repository on Webhook, Jira board on Polling', page());
export const AllGoodPhone: Story = phone(AllGood);

export const NothingConnected: Story = wide(
  'Nothing connected',
  page({
    status: status(copy.status.notSetUp),
    repository: emptyBlock('code', copy.code.connectFirst, copy.openConnections, connectionsHref),
    board: emptyBlock('board', copy.board.connectFirst, copy.openConnections, connectionsHref),
  }),
);
export const NothingConnectedPhone: Story = phone(NothingConnected);

export const NoRepository: Story = wide(
  'No repository',
  page({
    status: status(copy.status.noRepository, 'err'),
    repository: emptyBlock('code', copy.code.required, copy.code.choose),
  }),
);
export const NoRepositoryPhone: Story = phone(NoRepository);

export const NoBoard: Story = wide(
  'No board (repository only)',
  page({ board: emptyBlock('board', copy.board.optional, copy.board.choose) }),
);
export const NoBoardPhone: Story = phone(NoBoard);

export const RepositoryNeedsReconnect: Story = wide(
  'Repository needs reconnect',
  page({ status: status(copy.status.repositoryReconnect('GitHub'), 'err'), repository: reconnectRepo }),
);
export const RepositoryNeedsReconnectPhone: Story = phone(RepositoryNeedsReconnect);

export const BoardNeedsReconnect: Story = wide(
  'Board needs reconnect',
  page({ status: status(copy.status.boardReconnect('Jira'), 'err'), board: reconnectBoard }),
);
export const BoardNeedsReconnectPhone: Story = phone(BoardNeedsReconnect);

export const PluginNotInstalled: Story = wide(
  'Plugin not installed',
  page({
    status: status(copy.status.unavailable('Jira'), 'err'),
    board: boardBlock({
      choice: { name: 'Acme product board', provider: 'Jira', account: 'acme.atlassian.net', health: 'unavailable' },
      problems: [{ tone: 'off', text: copy.notInstalled('Jira') }],
    }),
  }),
);
export const PluginNotInstalledPhone: Story = phone(PluginNotInstalled);

export const WebhookNotSetUp: Story = wide(
  'Webhook chosen, not set up',
  page({
    status: status(copy.status.webhookNotSetUp('board')),
    board: boardBlock({
      trigger: trigger('board', 'ticket comments', copy.webhook),
      problems: [
        {
          tone: 'warn',
          text: copy.webhookNotSetUp('Jira'),
          actions: [action(copy.setUpWebhook, true), action(copy.usePolling('10 min'))],
        },
      ],
    }),
  }),
);
export const WebhookNotSetUpPhone: Story = phone(WebhookNotSetUp);

export const NobodyMatched: Story = wide(
  'Nobody matched to a member',
  page({
    status: status(copy.status.nobodyMatched('Jira')),
    board: boardProblem(copy.status.nobodyMatched('Jira'), action(copy.matchPeople, true)),
  }),
);
export const NobodyMatchedPhone: Story = phone(NobodyMatched);

export const PollingPaused: Story = wide(
  'Polling paused by a rate limit',
  page({
    status: status(copy.status.delayed('board')),
    board: boardBlock({
      trigger: trigger('board', 'ticket comments', copy.polling('10 min'), 'Last checked 12 min ago'),
      problems: [{ tone: 'warn', text: copy.paused('Jira', '14:40') }],
    }),
  }),
);
export const PollingPausedPhone: Story = phone(PollingPaused);

export const LastCheckFailed: Story = wide(
  'Last check failed',
  page({
    status: status(copy.status.delayed('board')),
    board: boardProblem(copy.checkFailed('14 min')),
  }),
);
export const LastCheckFailedPhone: Story = phone(LastCheckFailed);

export const CheckingNow: Story = wide(
  'Check now running',
  page({
    board: boardBlock({
      trigger: {
        ...trigger('board', 'ticket comments', copy.polling('10 min'), 'Last checked 2 min ago'),
        checkNow: { label: copy.checking, busy: true, onClick: noop },
      },
    }),
  }),
);
export const CheckingNowPhone: Story = phone(CheckingNow);

export const CheckNowRefused: Story = wide(
  'Check now refused',
  page({
    board: boardBlock({
      trigger: {
        ...trigger('board', 'ticket comments', copy.polling('10 min'), 'Last checked 2 min ago'),
        checkNow: { label: copy.checkNow, onClick: noop, error: copy.checkRefused('Jira', '14:40') },
      },
    }),
  }),
);
export const CheckNowRefusedPhone: Story = phone(CheckNowRefused);

export const WaitingForFirstComment: Story = wide(
  'Webhook, no comment yet',
  page({
    status: status(copy.status.waitingComment('repository'), 'ok'),
    repository: repositoryBlock({
      trigger: trigger('code', 'issue and pull request comments', copy.webhook, copy.noCommentYet),
    }),
  }),
);
export const WaitingForFirstCommentPhone: Story = phone(WaitingForFirstComment);

export const FirstCheckPending: Story = wide(
  'Polling, first check not done',
  page({
    status: status(copy.status.firstCheck('10 min'), 'ok'),
    board: boardBlock({ trigger: trigger('board', 'ticket comments', copy.polling('10 min')) }),
  }),
);
export const FirstCheckPendingPhone: Story = phone(FirstCheckPending);

const sharedRepository = repositoryBlock({
  trigger: trigger('code', 'pull request comments', copy.webhook, 'Last comment 3 hours ago'),
});
const sharedBoard = boardBlock({
  choice: { name: 'harbor-labs/invoicer-api', provider: 'GitHub', account: 'harbor-labs', health: 'working' },
  trigger: trigger('board', 'ticket comments', copy.polling('5 min'), 'Last checked 1 min ago · next in 4 min'),
});
export const SharedConnection: Story = wide(
  'One connection for both, different trigger modes',
  page({ repository: sharedRepository, board: sharedBoard }),
);
export const SharedConnectionPhone: Story = phone(SharedConnection);

export const SharedConnectionNeedsReconnect: Story = wide(
  'One connection for both needs reconnect (shown once)',
  page({
    status: status(copy.status.repositoryReconnect('GitHub'), 'err'),
    repository: reconnectRepo,
    board: {
      ...sharedBoard,
      choice: {
        name: 'harbor-labs/invoicer-api',
        provider: 'GitHub',
        account: 'harbor-labs',
        health: 'needs_reconnect',
      },
    },
  }),
);
export const SharedConnectionNeedsReconnectPhone: Story = phone(SharedConnectionNeedsReconnect);

export const Loading: Story = wide('Loading', page({ state: 'loading' }));
export const LoadingPhone: Story = phone(Loading);

export const LoadError: Story = wide(
  'Page load error',
  page({ state: 'error', error: { requestId: 'req_7Qd2m1' }, onRetry: noop }),
);
export const LoadErrorPhone: Story = phone(LoadError);

export const ViewOnly: Story = wide(
  'View only',
  page({
    repository: repositoryBlock({ onEdit: undefined }),
    board: boardBlock({
      onEdit: undefined,
      trigger: {
        label: copy.triggerLabel('ticket comments'),
        mode: copy.polling('10 min'),
        activity: 'Last checked 2 min ago · next in 8 min',
      },
    }),
  }),
);
export const ViewOnlyPhone: Story = phone(ViewOnly);

export const RunnerWarning: Story = wide('Runner setup warning on top', page(), runnerSetupWarnings.failed);
export const RunnerWarningPhone: Story = phone(RunnerWarning);

export const EditRepository: Story = wide('Edit the repository', page({ pane: repositoryPane() }));
export const EditRepositoryPhone: Story = phone(EditRepository);

export const EditBoard: Story = wide('Edit the board', page({ pane: boardPane() }));
export const EditBoardPhone: Story = phone(EditBoard);

export const EditSharedConnection: Story = wide(
  'Edit on a shared connection',
  page({ pane: repositoryPane({ notes: [copy.shared('board', 'repository')] }) }),
);
export const EditSharedConnectionPhone: Story = phone(EditSharedConnection);

export const MoveBoard: Story = wide(
  'Move the board to Jira: Polling picked, with the reason',
  page({
    pane: boardPane({
      canSave: false,
      picker: boardPicker({ value: { ...boardPicker().value, path: null } }),
      trigger: notSetUp('polling'),
    }),
  }),
);
export const MoveBoardPhone: Story = phone(MoveBoard);

export const WebhookNotOnDeployment: Story = wide(
  'Webhooks are not set up on this deployment',
  page({
    pane: boardPane({
      trigger: { ...notSetUp('polling'), webhookReady: { ready: false, reason: 'deployment_not_ready' } },
    }),
  }),
);
export const WebhookNotOnDeploymentPhone: Story = phone(WebhookNotOnDeployment);

export const LeavesWebhook: Story = wide(
  'Save leaves a webhook behind',
  page({ pane: boardPane({ notes: [copy.oldWebhook('GitHub')] }) }),
);
export const LeavesWebhookPhone: Story = phone(LeavesWebhook);

export const KeepWebhook: Story = wide(
  'The other side still uses the webhook',
  page({ pane: boardPane({ notes: [copy.keepWebhook('GitHub', 'repository')] }) }),
);
export const KeepWebhookPhone: Story = phone(KeepWebhook);

export const SearchList: Story = wide(
  'Edit pane with search (more than 8 boards)',
  page({ pane: boardPane({ picker: boardPicker({ items: { state: 'ready', list: manyBoards } }) }) }),
);
export const SearchListPhone: Story = phone(SearchList);

const listState = (state: 'loading' | 'error' | 'ready') =>
  page({
    pane: boardPane({
      canSave: false,
      picker: boardPicker({ value: { ...boardPicker().value, path: null }, items: { state, list: [] } }),
    }),
  });
export const ListLoading: Story = wide('Edit pane, the list loads', listState('loading'));
export const ListLoadingPhone: Story = phone(ListLoading);
export const ListFailed: Story = wide('Edit pane, the list failed', listState('error'));
export const ListFailedPhone: Story = phone(ListFailed);
export const ListEmpty: Story = wide('Edit pane, the list is empty', listState('ready'));
export const ListEmptyPhone: Story = phone(ListEmpty);

export const Saving: Story = wide('Saving', page({ pane: boardPane({ saving: true }) }));
export const SavingPhone: Story = phone(Saving);

export const SaveFailed: Story = wide('Save failed', page({ pane: boardPane({ error: copy.saveFailed }) }));
export const SaveFailedPhone: Story = phone(SaveFailed);

export const ChangeRefused: Story = wide(
  'Change refused, runs in progress',
  page({ pane: boardPane({ refusal: { runsInProgress: 2, runsHref } }) }),
);
export const ChangeRefusedPhone: Story = phone(ChangeRefused);

export const DiscardChanges: Story = wide(
  'Unsaved changes ask before they are dropped',
  page({ pane: boardPane(), discard: { onKeep: noop, onDiscard: noop } }),
);
export const DiscardChangesPhone: Story = phone(DiscardChanges);

const removal = {
  open: true,
  mode: 'remove' as const,
  provider: 'Jira',
  serves: { code: false, board: true },
  side: 'board' as const,
  webhookNote: false,
  busy: false,
  onConfirm: noop,
  onCancel: noop,
};
export const RemoveConfirm: Story = wide('Remove from project, confirm', page({ pane: boardPane(), remove: removal }));
export const RemoveConfirmPhone: Story = phone(RemoveConfirm);

export const RemoveRefused: Story = wide(
  'Remove refused, runs in progress',
  page({ pane: boardPane(), remove: { ...removal, refusal: { runsInProgress: 2, runsHref } } }),
);
export const RemoveRefusedPhone: Story = phone(RemoveRefused);
