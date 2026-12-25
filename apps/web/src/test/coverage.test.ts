import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { toId, storyNameFromExport, isExportStory } from 'storybook/internal/csf';
import { boardStories, screenStories, stateStories, storyHref, type BoardStory } from '@/screens/storyIds';

const canvas = JSON.parse(
  readFileSync(resolve(__dirname, '../../../../design/archived-prototype/project/canvas.json'), 'utf8'),
) as { order: string[] };
// Boards the product dropped on purpose and no longer draws. The connections page redesign replaces the
// connect-with-credentials modal with a pane; the sign-in redesign (login provider plugins design, "Visual design")
// drops the "Proof of concept." footer and the sample pane, so these boards have no story.
// The merged Connections page replaces the Agents destination (list, add, edit, delete and phone boards).
// The redesigned Repository and board page (#688) replaces the GitHub connection and two-section boards
// (`DeskAgentGitHub*`, `DeskAgentConnection*`); its states are in `repositoryBoard.stories.tsx`.
const RETIRED_BOARDS = new Set([
  'ProjectConnectionsConnecting',
  'SignInProofOfConcept',
  'DeskAgentList',
  'DeskAgentListEmpty',
  'DeskAgentListError',
  'DeskAgentListLoading',
  'DeskAgentListPaged',
  'DeskAgentListProjectAdmin',
  'DeskAgentListReadOnly',
  'DeskAgentListTesting',
  'DeskAgentRowMenu',
  'DeskAgentTestFailed',
  'DeskAgentDefaultChanged',
  'DeskAgentAdd',
  'DeskAgentAddForm',
  'DeskAgentAddCodex',
  'DeskAgentAddOpenCode',
  'DeskAgentAddFieldErrors',
  'DeskAgentAddPartial',
  'DeskAgentAddSaving',
  'DeskAgentEdit',
  'DeskAgentEditWork',
  'DeskAgentEditCodex',
  'DeskAgentEditOpenCode',
  'DeskAgentEditAddressChanged',
  'DeskAgentEditReplace',
  'DeskAgentEditNoCredential',
  'DeskAgentEditSaving',
  'DeskAgentEditGone',
  'DeskAgentEditModelFallback',
  'DeskAgentEditModelLoading',
  'DeskAgentDelete',
  'DeskAgentDeleteBlocked',
  'DeskAgentDeleteBlockedRuns',
  'DeskAgentDeleteError',
  'DeskAgentDeleting',
  'DeskAgentPhone',
  'DeskAgentAddPhone',
  'DeskAgentEditPhone',
  'DeskAgentRowMenuPhone',
  'DeskAgentDeletePhone',
  'DeskAgentGitHub',
  'DeskAgentGitHubPolling',
  'DeskAgentGitHubCheckingNow',
  'DeskAgentGitHubCheckRefused',
  'DeskAgentGitHubTriggerError',
  'DeskAgentGitHubLoading',
  'DeskAgentGitHubError',
  'DeskAgentGitHubPhone',
  'DeskAgentConnection',
  'DeskAgentConnectionNeedsReconnect',
  'DeskAgentConnectionUnavailable',
  'DeskAgentConnectionSame',
  'DeskAgentConnectionMixed',
  'DeskAgentConnectionSettingUp',
  'DeskAgentConnectionWebhookUnavailable',
  'DeskAgentConnectionWebhookMissing',
  'DeskAgentConnectionSaveError',
  'DeskAgentConnectionLoading',
  'DeskAgentConnectionError',
  'DeskAgentConnectionNoPlugins',
  'DeskAgentConnectionNotSet',
  'DeskAgentConnectionNotSetPhone',
  'DeskAgentConnectionPickerSelected',
  'DeskAgentConnectionPickerLoading',
  'DeskAgentConnectionPickerError',
  'DeskAgentConnectionPickerEmpty',
  'DeskAgentConnectionPickerNeedsReconnect',
  'DeskAgentConnectionRepositoryOnly',
  'DeskAgentConnectionBoardOnly',
  'DeskAgentConnectionChanging',
  'DeskAgentConnectionSaving',
  'DeskAgentConnectionSaveRefused',
  'DeskAgentConnectionClearConfirm',
  'DeskAgentConnectionClearBoardConfirm',
  'DeskAgentConnectionClearing',
  'DeskAgentConnectionClearRefused',
]);
const order = canvas.order.map((f) => f.replace(/\.dc\.html$/, '')).filter((board) => !RETIRED_BOARDS.has(board));

type StoryModule = { default: { title: string; excludeStories?: unknown; includeStories?: unknown } } & Record<
  string,
  unknown
>;
const modules = Object.values(import.meta.glob<StoryModule>('../screens/*.stories.tsx', { eager: true }));
// The Pagination board shows a component, not a screen, so its story file is looked up beside the screens.
const boardModules = [
  ...modules,
  ...Object.values(import.meta.glob<StoryModule>('../components/Pagination.stories.tsx', { eager: true })),
  ...Object.values(import.meta.glob<StoryModule>('../components/ConnectionRow.stories.tsx', { eager: true })),
];

describe('storybook coverage of prototype boards', () => {
  it('lists exactly the 605 boards of canvas.json that are not retired, in order', () => {
    expect(order).toHaveLength(605);
    expect(Object.keys(boardStories)).toEqual(order);
  });

  it.each(order)('board %s has a story', (board) => {
    const { title, exportName } = boardStories[board as keyof typeof boardStories];
    const mod = boardModules.find((m) => m.default.title === title);
    expect(mod, `no stories file with title ${title}`).toBeDefined();
    expect(Object.keys(mod!), `${title} lacks export ${exportName}`).toContain(exportName);
  });

  it.each(Object.entries(stateStories))(
    'state %s has a story and names a real board',
    (_name, { title, exportName, board }) => {
      expect(order).toContain(board);
      const mod = boardModules.find((m) => m.default.title === title);
      expect(Object.keys(mod!), `${title} lacks export ${exportName}`).toContain(exportName);
    },
  );

  it('has a story for every screen story registered without a board', () => {
    for (const { title, exportName } of Object.values<BoardStory>(screenStories)) {
      const mod = boardModules.find((m) => m.default.title === title);
      expect(Object.keys(mod ?? {}), `${title} lacks export ${exportName}`).toContain(exportName);
    }
  });

  it('has no screen story export that maps to no board or listed story', () => {
    const listed: BoardStory[] = [
      ...Object.values(boardStories),
      ...Object.values(stateStories),
      ...Object.values<BoardStory>(screenStories),
    ];
    const known = new Set(listed.map((b) => `${b.title}#${b.exportName}`));
    const orphans: string[] = [];
    for (const m of modules) {
      for (const key of Object.keys(m)) {
        if (key === 'default' || !isExportStory(key, m.default as never)) continue;
        if (!known.has(`${m.default.title}#${key}`)) orphans.push(`${m.default.title}#${key}`);
      }
    }
    expect(orphans).toEqual([]);
  });
});

describe('resource allocation boards', () => {
  const resourceBoards = order.filter((b) => /^(OrgResources|PlatformCapacity)/.test(b));

  it('registers the 15 OrgResources and 16 PlatformCapacity boards of the prototype together', () => {
    expect(resourceBoards.filter((b) => b.startsWith('OrgResources'))).toHaveLength(15);
    expect(resourceBoards.filter((b) => b.startsWith('PlatformCapacity'))).toHaveLength(16);
  });

  it('maps every one of them in the parity script', () => {
    const parity = readFileSync(resolve(__dirname, '../../scripts/parity.mjs'), 'utf8');
    for (const board of resourceBoards) {
      expect(parity, `parity.mjs has no story for ${board}`).toContain(`${board}: ['Screens/Resources', '${board}']`);
    }
  });

  it('keeps the two states that have no board of their own in the state list', () => {
    expect(stateStories.PlatformCapacityReadOnly.board).toBe('PlatformCapacity');
    expect(stateStories.PlatformCapacityNoLimits.board).toBe('PlatformCapacity');
  });
});

describe('limits, runner size and queued run boards (#367)', () => {
  const boards = [
    ...['Runner', 'RunnerAboveMax', 'RunnerFieldErrors', 'RunnerReadOnly', 'RunnerSaving'].map(
      (s) => `DeskAgentLimits${s}`,
    ),
    ...['NoLimits', 'PlatformUnset', 'UsageLoading', 'UsageError'].map((s) => `DeskAgentLimits${s}`),
    'Setup2AgentCodexRunner',
    'Setup2AgentCodexRunnerFieldErrors',
    'RunsWaiting',
    'RunsBlockedNoLimits',
    'RunsBlockedPlatformUnset',
    'RunWaiting',
    'RunBlockedNoLimits',
    'RunBlockedNoProjectLimits',
    'RunBlockedPlatformUnset',
    'RunFailedTooBig',
  ];

  it('registers the 19 boards of the prototype in canvas.json and the story ids together', () => {
    expect(boards).toHaveLength(19);
    for (const board of boards) expect(order, `canvas.json lacks ${board}`).toContain(board);
    for (const board of boards) expect(Object.keys(boardStories), `storyIds lacks ${board}`).toContain(board);
  });

  it('maps every one of them in the parity script', () => {
    const parity = readFileSync(resolve(__dirname, '../../scripts/parity.mjs'), 'utf8');
    for (const board of boards)
      expect(parity, `parity.mjs has no story for ${board}`).toContain(`  ${board}: ['Screens/`);
  });

  it('keeps the audit label stories in the state list, each on its audit board', () => {
    expect(stateStories.PlatformAuditResourceLimits.board).toBe('PlatformAudit');
    expect(stateStories.OrgAuditResourceLimits.board).toBe('OrgAudit');
    expect(stateStories.DeskAuditResourceLimits.board).toBe('DeskAudit');
  });
});

describe('Connections boards (project connections)', () => {
  const boards = [
    'ProjectConnections',
    ...[
      'ConnectFieldErrors',
      'ConnectFields',
      'ConnectFilePicked',
      'ConnectFormError',
      'ConnectKeyMismatch',
      'ConnectMethod',
      'ConnectRedirecting',
      'Disconnect',
      'DisconnectBoard',
      'DisconnectNotUsed',
      'DisconnectRefused',
      'DisconnectRepository',
      'Disconnecting',
      'Empty',
      'Error',
      'Loading',
      'NeedsReconnect',
      'NotUsed',
      'Phone',
      'ReconnectFields',
      'ReturnError',
      'RowMenu',
      'Unavailable',
    ].map((s) => `ProjectConnections${s}`),
  ];

  it('registers the 24 boards of the prototype in canvas.json and the story ids together', () => {
    expect(boards).toHaveLength(24);
    for (const board of boards) expect(order, `canvas.json lacks ${board}`).toContain(board);
    for (const board of boards) expect(Object.keys(boardStories), `storyIds lacks ${board}`).toContain(board);
  });

  it('maps every one of them in the parity script', () => {
    const parity = readFileSync(resolve(__dirname, '../../scripts/parity.mjs'), 'utf8');
    for (const board of boards)
      expect(parity, `parity.mjs has no story for ${board}`).toContain(`  ${board}: ['Screens/Connections', `);
  });

  it('no longer registers the retired ProjectConnectionsConnecting board', () => {
    expect([...RETIRED_BOARDS]).toContain('ProjectConnectionsConnecting');
    expect(order.filter((b) => b === 'ProjectConnectionsConnecting')).toEqual([]);
    expect(Object.keys(boardStories).filter((b) => b === 'ProjectConnectionsConnecting')).toEqual([]);
    const parity = readFileSync(resolve(__dirname, '../../scripts/parity.mjs'), 'utf8');
    expect(parity).not.toContain('ProjectConnectionsConnecting:');
  });

  it('no longer registers the org Connections boards', () => {
    expect(order.filter((b) => b.startsWith('OrgConnections'))).toEqual([]);
    expect(Object.keys(boardStories).filter((b) => b.startsWith('OrgConnections'))).toEqual([]);
  });
});

describe('Runs notice, projects notice and name-only wizard boards (project connections)', () => {
  const boards = [
    'RunsNoRepository',
    'RunsNoRepositoryMember',
    'RunsNoBoard',
    'RunsNoBoardMember',
    'RunsGitAccessMember',
    'ProjectsNoRepository',
    'ProjectsNoRepositoryViewer',
    'Setup1NameOnly',
  ];

  it('registers the 8 boards of the prototype in canvas.json and the story ids together', () => {
    expect(boards).toHaveLength(8);
    for (const board of boards) expect(order, `canvas.json lacks ${board}`).toContain(board);
    for (const board of boards) expect(Object.keys(boardStories), `storyIds lacks ${board}`).toContain(board);
  });

  it('maps every one of them in the parity script', () => {
    const parity = readFileSync(resolve(__dirname, '../../scripts/parity.mjs'), 'utf8');
    for (const board of boards)
      expect(parity, `parity.mjs has no story for ${board}`).toContain(`  ${board}: ['Screens/`);
  });
});

describe('Provider users boards (provider user mapping)', () => {
  const boards = [
    'ProviderUsers',
    ...[
      'Loading',
      'Empty',
      'Error',
      'Forbidden',
      'Paged',
      'ReadOnly',
      'NotWorking',
      'Mapped',
      'Phone',
      'RemoveConfirm',
      'Removing',
      'RemoveError',
      'Add',
      'AddLoading',
      'AddSearch',
      'AddMember',
      'AddNoMatch',
      'AddUnmappable',
      'AddListError',
      'AddReauth',
      'AddTyped',
      'AddNotFound',
      'AddFieldErrors',
      'AddAlreadyMapped',
      'AddSaving',
      'AddFormError',
    ].map((s) => `ProviderUsers${s}`),
  ];

  it('registers the 27 boards of the prototype in canvas.json and the story ids together', () => {
    expect(boards).toHaveLength(27);
    for (const board of boards) expect(order, `canvas.json lacks ${board}`).toContain(board);
    for (const board of boards) expect(Object.keys(boardStories), `storyIds lacks ${board}`).toContain(board);
  });

  it('maps every one of them in the parity script', () => {
    const parity = readFileSync(resolve(__dirname, '../../scripts/parity.mjs'), 'utf8');
    for (const board of boards)
      expect(parity, `parity.mjs has no story for ${board}`).toContain(`  ${board}: ['Screens/`);
  });
});

describe('project health boards (multi-provider projects)', () => {
  const boards = [
    ...['', 'Reconnect', 'Unavailable'].map((s) => `RunsSideMenuBoard${s}`),
    'RunsConnectionNeedsReconnect',
    'RunsProviderUnavailable',
  ];

  it('registers the 5 boards of the prototype in canvas.json and the story ids together', () => {
    expect(boards).toHaveLength(5);
    for (const board of boards) expect(order, `canvas.json lacks ${board}`).toContain(board);
    for (const board of boards) expect(Object.keys(boardStories), `storyIds lacks ${board}`).toContain(board);
  });

  it('maps every one of them in the parity script', () => {
    const parity = readFileSync(resolve(__dirname, '../../scripts/parity.mjs'), 'utf8');
    for (const board of boards)
      expect(parity, `parity.mjs has no story for ${board}`).toContain(`  ${board}: ['Screens/`);
  });
});

describe('ticket ref and run ref boards (multi-provider projects)', () => {
  const boards = ['RunSucceededMixed', 'RunChangeRequestNotOpened', 'RunsChangeRequestOnly'];

  it('registers the 3 boards of the prototype in canvas.json and the story ids together', () => {
    for (const board of boards) expect(order, `canvas.json lacks ${board}`).toContain(board);
    for (const board of boards) expect(Object.keys(boardStories), `storyIds lacks ${board}`).toContain(board);
  });

  it('maps every one of them in the parity script', () => {
    const parity = readFileSync(resolve(__dirname, '../../scripts/parity.mjs'), 'utf8');
    for (const board of boards)
      expect(parity, `parity.mjs has no story for ${board}`).toContain(`  ${board}: ['Screens/`);
  });
});

describe('Profile, sign-in methods and runs notice boards', () => {
  const boards = [
    ...['', 'Loading', 'Error', 'LastMethod', 'MethodAdding', 'MethodRemoveFailed', 'AccountMenu', 'Phone'].map(
      (s) => `Profile${s}`,
    ),
    'SignInMethods',
    'SignInSigningIn',
    'SignInError',
    'SignInEmailUsed',
    'RunsUnlinkedBanner',
  ];

  it('registers the 13 boards of the prototype in canvas.json and the story ids together', () => {
    expect(boards).toHaveLength(13);
    for (const board of boards) expect(order, `canvas.json lacks ${board}`).toContain(board);
    for (const board of boards) expect(Object.keys(boardStories), `storyIds lacks ${board}`).toContain(board);
  });

  it('maps every one of them in the parity script', () => {
    const parity = readFileSync(resolve(__dirname, '../../scripts/parity.mjs'), 'utf8');
    for (const board of boards)
      expect(parity, `parity.mjs has no story for ${board}`).toContain(`  ${board}: ['Screens/`);
  });
});

describe('System prompt boards (platform ticket prompt template)', () => {
  const boards = [
    '',
    ...[
      'Customized',
      'Dirty',
      'Invalid',
      'Saving',
      'SaveFailed',
      'Saved',
      'Preview',
      'Previewing',
      'PreviewError',
      'PreviewInvalid',
      'Loading',
      'Error',
      'Forbidden',
      'RestoreConfirm',
      'RestoreRestoring',
      'RestoreError',
      'Restored',
    ],
  ].map((s) => `PlatformSystemPrompt${s}`);

  it('registers the 18 boards of the prototype in canvas.json and the story ids together', () => {
    expect(boards).toHaveLength(18);
    for (const board of boards) expect(order, `canvas.json lacks ${board}`).toContain(board);
    for (const board of boards) expect(Object.keys(boardStories), `storyIds lacks ${board}`).toContain(board);
  });

  it('maps every one of them in the parity script', () => {
    const parity = readFileSync(resolve(__dirname, '../../scripts/parity.mjs'), 'utf8');
    for (const board of boards)
      expect(parity, `parity.mjs has no story for ${board}`).toContain(`  ${board}: ['Screens/System prompt', `);
  });
});

describe('connection missing, provider users menu and sign-in only boards (provider user mapping)', () => {
  // DeskAgentConnectionMissing and OrgConnectionsRowMenuProviderUsers are retired with the org Connections page.
  const boards = ['RunsConnectionMissing', 'RunsConnectionMissingMember', 'ProfileSignInOnly'];

  it('no longer registers the retired DeskAgentConnectionMissing board', () => {
    expect(order.filter((b) => b === 'DeskAgentConnectionMissing')).toEqual([]);
    expect(Object.keys(boardStories).filter((b) => b === 'DeskAgentConnectionMissing')).toEqual([]);
  });

  it('registers the 3 boards of the prototype in canvas.json and the story ids together', () => {
    expect(boards).toHaveLength(3);
    for (const board of boards) expect(order, `canvas.json lacks ${board}`).toContain(board);
    for (const board of boards) expect(Object.keys(boardStories), `storyIds lacks ${board}`).toContain(board);
  });

  it('maps every one of them in the parity script', () => {
    const parity = readFileSync(resolve(__dirname, '../../scripts/parity.mjs'), 'utf8');
    for (const board of boards)
      expect(parity, `parity.mjs has no story for ${board}`).toContain(`  ${board}: ['Screens/`);
  });
});

describe('screens layout', () => {
  it('every Screens stories file sets parameters.layout to fullscreen', () => {
    expect(modules).toHaveLength(18);
    for (const m of modules) {
      const meta = m.default as { title: string; parameters?: { layout?: string } };
      expect(meta.parameters?.layout, meta.title).toBe('fullscreen');
    }
  });
});

describe('storyHref', () => {
  it('builds Storybook ids from title and export name', () => {
    expect(storyHref('Main')).toBe('?path=/story/screens-overview--main');
    expect(storyHref('SignIn')).toBe('?path=/story/screens-entry--sign-in');
    expect(storyHref('RunStarting')).toBe('?path=/story/screens-run-detail--run-starting');
    expect(storyHref('Setup1NameOnly')).toBe('?path=/story/screens-setup--setup-1-name-only');
    expect(storyHref('DeskSkillDelete')).toBe('?path=/story/screens-desk--desk-skill-delete');
  });

  it('matches Storybook toId for every board', () => {
    for (const board of order) {
      const { title, exportName } = boardStories[board as keyof typeof boardStories];
      expect(storyHref(board as keyof typeof boardStories)).toBe(
        `?path=/story/${toId(title, storyNameFromExport(exportName))}`,
      );
    }
  });
});

describe('Setup script boards of a runner (DeskRunnerScript*)', () => {
  const scriptBoards = Object.entries(boardStories).filter(([board]) =>
    /^DeskSetup(?!Environment|SideMenu|Phone)/.test(board),
  );

  it('registers the script boards on the DeskRunnerScript* stories', () => {
    expect(scriptBoards.length).toBeGreaterThan(0);
    for (const [board, story] of scriptBoards)
      expect(story.exportName, `${board} points at a story that is not DeskRunnerScript*`).toMatch(/^DeskRunnerScript/);
  });

  it('names the DeskRunnerScript* story wherever the parity script maps one of them', () => {
    const parity = readFileSync(resolve(__dirname, '../../scripts/parity.mjs'), 'utf8');
    const mapped = scriptBoards.filter(([board]) => parity.includes(`  ${board}: ['`));
    expect(mapped.length).toBeGreaterThan(0);
    for (const [board, story] of mapped)
      expect(parity, `parity.mjs does not map ${board}`).toContain(
        `  ${board}: ['${story.title}', '${story.exportName}']`,
      );
  });
});
