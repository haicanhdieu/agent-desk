// Design only (not promoted): one clickable prototype of the Runners pages and the Spawner form's Where, joined in one
// project shell. It holds its own state in memory, so a reload starts over. The single stories beside it keep each
// state drawn on its own; this file only wires the same screens together. It is deleted with next-stories/runners.
import { useState, type MouseEvent } from 'react';
import type { RunnerSize } from '@agentdesk/contracts';
import type { EnvEntryRow } from '@/components/EnvEntryList';
import type { ScriptVersion } from '@/components/VersionHistory';
import { agentModelsFixtures } from '@/mocks/dto/agentModels';
import { harborOrg } from '@/screens/orgShellFrame';
import { ShellFrame } from '@/screens/shellFrame';
import { toModelList, type RuleDraft } from '../../spawners/src/components';
import {
  agentSettings,
  ruleAgentOptions,
  scheduleTimeZones,
  skills,
  spawners as spawnerFixtures,
  weeklyNextRuns,
} from '../../spawners/src/mocks';
import type { Rule } from '../../spawners/src/mocks/types';
import { DeskRules } from '../../spawners/src/screens/DeskRules';
import type { RunnerListItem } from '../src/components/RunnerList';
import type { RunnerWhereOption } from '../src/components/RunnerWhere';
import {
  deskFrame,
  envBoardSecretRows,
  envVariableRows,
  PLATFORM_DEFAULT_SIZE,
  PROJECT_MAXIMUM,
  projectMenuFixtures,
  projectSwitchFixtures,
  projects,
  runnerFixtures,
  runnerHref,
  runnerIds,
  runnerSizeText,
  runnerUsageText,
  setupPlugins,
  setupScript,
  user,
} from '../src/mocks';
import {
  DeskRunners,
  type RunnerGeneralDraft,
  type RunnerPaneTab,
  type DeskRunnersProps,
} from '../src/screens/DeskRunners';
import type { EnvListGroup } from '../src/screens/DeskSetupEnvironment';
import type { RunnerSetupScriptProps } from '../src/screens/RunnerSetupScript';
import { SpawnerPaneWhere } from '../on-spawners/SpawnerPaneWhere';

/** One runner as the prototype keeps it. */
interface ProtoRunner {
  id: string;
  name: string;
  description: string;
  isDefault: boolean;
  size: RunnerSize;
  variables: EnvEntryRow[];
  secrets: EnvEntryRow[];
  /** Newest first; empty when the runner has no setup script. */
  versions: ScriptVersion[];
}

type Page = 'runners' | 'spawners';
type SpawnerTab = 'all' | 'command' | 'schedule';
type Dialog = { kind: 'new' } | { kind: 'duplicate' } | { kind: 'delete' } | null;
type SpawnerForm = { id: string | null; draft: RuleDraft; runnerId: string | null; error?: string } | null;

const MAX_RUNNERS = 20;
const PROJECT_BASE = '/o/harbor-labs/p/invoicer-api';
const SPAWNERS_HREF = `${PROJECT_BASE}/spawners`;

const versionsUpTo = (latest: number | null): ScriptVersion[] =>
  latest === null
    ? []
    : Array.from({ length: latest }, (_, i) => latest - i).map((version, i) => ({
        version,
        author: i % 2 === 0 ? 'kim-hale' : 'dana-ortiz',
        ago: i === 0 ? '2 days ago' : 'Nov 3',
        ...(version === 1 ? {} : { note: 'Update the setup script' }),
      }));

const startRunners = (): ProtoRunner[] =>
  runnerFixtures.map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description ?? '',
    isDefault: r.isDefault,
    size: r.effectiveSize,
    variables: envVariableRows.slice(0, r.variables),
    secrets: envBoardSecretRows.slice(0, r.secrets),
    versions: versionsUpTo(r.setupState.version),
  }));

/** Which runner each fixture spawner picks: null is Project default (counted on the default runner, BR-4). */
const startPicks = (): Record<string, string | null> => ({
  r1: runnerIds.nightly,
  r2: runnerIds.default,
  r3: null,
  r4: null,
  r5: null,
  r6: null,
  s1: runnerIds.largeBuild,
  s2: runnerIds.nightly,
  s3: runnerIds.triage,
});

const aboveMaximum = (size: RunnerSize) =>
  size.cpuMillicores > PROJECT_MAXIMUM.cpuMillicores || size.memoryMiB > PROJECT_MAXIMUM.memoryMiB;

const contents = (r: ProtoRunner) => {
  const n = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
  const latest = r.versions[0]?.version;
  return [
    n(r.variables.length, 'variable', 'variables'),
    n(r.secrets.length, 'secret', 'secrets'),
    latest === undefined ? 'no setup script' : `setup v${latest}`,
  ].join(' · ');
};

const spawnerName = (rule: Rule) => rule.name || `/${rule.command}`;

const blankDraft = (): RuleDraft => ({
  name: '',
  command: '',
  target: 'issue',
  labels: [],
  skill: skills[0]?.name ?? '',
  agentId: null,
  model: null,
  enabled: true,
});

const draftOf = (rule: Rule): RuleDraft => {
  const draft: Partial<Rule> = { ...rule };
  delete draft.id;
  delete draft.stats;
  delete draft.warning;
  delete draft.paused;
  return draft as RuleDraft;
};

const modelField = {
  list: toModelList({ status: 'success', data: agentModelsFixtures.live }, null),
  defaultModel: 'claude-opus-4-5-20251101',
  settingsHref: '#',
};

/** The project menu with Spawners and Runners, and the open page marked. */
const menuFor = (page: Page) => {
  const full = projectMenuFixtures.full;
  return {
    ...full,
    groups: full.groups.map((g) => ({
      ...g,
      items: g.items?.map((it) => {
        const item = it.href.endsWith('/rules') ? { ...it, label: 'Spawners', href: SPAWNERS_HREF } : it;
        const active =
          (page === 'spawners' && item.href === SPAWNERS_HREF) ||
          (page === 'runners' && item.href.endsWith('/desk/runners'));
        return { ...item, active: active || undefined };
      }),
    })),
  };
};

/** The Runners page (list, General, Environment, Setup script, New, Duplicate, Delete) and the Spawners board with Where. */
export function RunnersPrototype({ start = 'runners' }: { start?: Page }) {
  const [page, setPage] = useState<Page>(start);
  const [runners, setRunners] = useState<ProtoRunner[]>(startRunners);
  const [activeId, setActiveId] = useState<string>(runnerIds.default);
  const [tab, setTab] = useState<RunnerPaneTab>('general');
  const [dialog, setDialog] = useState<Dialog>(null);
  const [dialogError, setDialogError] = useState<string>();
  const [generalErrors, setGeneralErrors] = useState<DeskRunnersProps['generalErrors']>();
  const [saveCount, setSaveCount] = useState(0);
  const [rules, setRules] = useState<Rule[]>(spawnerFixtures);
  const [picks, setPicks] = useState<Record<string, string | null>>(startPicks);
  const [spawnerTab, setSpawnerTab] = useState<SpawnerTab>('all');
  const [form, setForm] = useState<SpawnerForm>(null);

  const active = runners.find((r) => r.id === activeId) ?? runners[0];
  const defaultRunner = runners.find((r) => r.isDefault);
  const usersOf = (id: string) =>
    rules.filter((rule) => {
      const pick = picks[rule.id] ?? null;
      return pick === id || (pick === null && id === defaultRunner?.id);
    });

  const listItems: RunnerListItem[] = runners.map((r) => ({
    id: r.id,
    name: r.name,
    isDefault: r.isDefault,
    aboveMaximum: aboveMaximum(r.size),
    size: runnerSizeText(r.size),
    contents: contents(r),
    usage: runnerUsageText(usersOf(r.id).length),
    href: runnerHref(r.id),
  }));
  const whereOptions: RunnerWhereOption[] = runners.map((r) => ({
    id: r.id,
    name: r.name,
    ...(r.description !== '' && { description: r.description }),
    size: runnerSizeText(r.size),
    aboveMaximum: aboveMaximum(r.size),
    variables: r.variables.length,
    secrets: r.secrets.length,
    setupVersion: r.versions[0]?.version ?? null,
    isDefault: r.isDefault,
    href: runnerHref(r.id),
  }));

  const patchRunner = (id: string, patch: (r: ProtoRunner) => Partial<ProtoRunner>) =>
    setRunners((all) => all.map((r) => (r.id === id ? { ...r, ...patch(r) } : r)));

  const openRunner = (id: string, nextTab: RunnerPaneTab = 'general') => {
    setPage('runners');
    setActiveId(id);
    setTab(nextTab);
    setGeneralErrors(undefined);
  };

  // Every link in the shell, the list and Where stays inside the prototype: the menu switches pages, a runner link
  // opens that runner on the Runners page, and any other link does nothing.
  const onLinkClick = (event: MouseEvent<HTMLDivElement>) => {
    const anchor = (event.target as HTMLElement).closest('a');
    if (!anchor) return;
    const href = anchor.getAttribute('href') ?? '';
    event.preventDefault();
    if (href === SPAWNERS_HREF) {
      setPage('spawners');
      return;
    }
    const runner = /[?&]runner=([^&]+)/.exec(href)?.[1];
    if (runner) {
      const tabParam = /[?&]tab=([^&]+)/.exec(href)?.[1];
      openRunner(
        decodeURIComponent(runner),
        tabParam === 'environment' || tabParam === 'script' ? tabParam : 'general',
      );
      return;
    }
    if (href.endsWith('/desk/runners')) setPage('runners');
  };

  const saveGeneral = (draft: RunnerGeneralDraft) => {
    const name = draft.name.trim();
    const errors: NonNullable<DeskRunnersProps['generalErrors']> = {};
    if (runners.some((r) => r.id !== active?.id && r.name.toLowerCase() === name.toLowerCase()))
      errors.name = `Another runner in this project is called ${name}.`;
    if (draft.size.cpuMillicores > PROJECT_MAXIMUM.cpuMillicores)
      errors.cpu = "Runner size is larger than this project's maximum";
    if (draft.size.memoryMiB > PROJECT_MAXIMUM.memoryMiB)
      errors.memory = "Runner size is larger than this project's maximum";
    if (Object.keys(errors).length > 0 || !active) {
      setGeneralErrors(errors);
      return;
    }
    setGeneralErrors(undefined);
    setRunners((all) =>
      all.map((r) =>
        r.id === active.id
          ? {
              ...r,
              name,
              description: draft.description,
              size: draft.size,
              isDefault: r.isDefault || draft.makeDefault,
            }
          : draft.makeDefault
            ? { ...r, isDefault: false }
            : r,
      ),
    );
    setSaveCount((n) => n + 1);
  };

  const createRunner = (name: string) => {
    const trimmed = name.trim();
    if (runners.some((r) => r.name.toLowerCase() === trimmed.toLowerCase())) {
      setDialogError(`Another runner in this project is called ${trimmed}.`);
      return;
    }
    const id = `proto-${Date.now()}`;
    const source = dialog?.kind === 'duplicate' ? active : undefined;
    const created: ProtoRunner = source
      ? {
          ...source,
          id,
          name: trimmed,
          isDefault: false,
          secrets: source.secrets.map((s) => ({ ...s, meta: 'Copied just now' })),
          versions: source.versions.length
            ? [{ version: 1, author: 'you', ago: 'just now', note: `Copied from ${source.name}` }]
            : [],
        }
      : {
          id,
          name: trimmed,
          description: '',
          isDefault: false,
          size: PLATFORM_DEFAULT_SIZE,
          variables: [],
          secrets: [],
          versions: [],
        };
    setRunners((all) => [...all, created]);
    setDialog(null);
    setDialogError(undefined);
    openRunner(id);
  };

  const deleteDialog = (): DeskRunnersProps['deleteDialog'] => {
    if (dialog?.kind !== 'delete' || !active) return undefined;
    const close = () => setDialog(null);
    const base = { name: active.name, onKeep: close, onDelete: close };
    if (active.isDefault) return { ...base, state: 'blockedDefault' };
    const users = usersOf(active.id);
    if (users.length > 0)
      return { ...base, state: 'blockedSpawners', spawners: { count: users.length, names: users.map(spawnerName) } };
    return {
      ...base,
      state: 'confirm',
      onDelete: () => {
        setRunners((all) => all.filter((r) => r.id !== active.id));
        setDialog(null);
        if (defaultRunner) openRunner(defaultRunner.id);
      },
    };
  };

  const envGroup = (key: 'variables' | 'secrets'): EnvListGroup => {
    const id = active?.id ?? '';
    const entries = active?.[key] ?? [];
    const row = (name: string, value: string): EnvEntryRow =>
      key === 'secrets' ? { name, meta: 'Set just now by you' } : { name, value };
    return {
      entries,
      canWrite: true,
      onCreate: ({ name, value }) => {
        patchRunner(id, (r) => ({ [key]: [...r[key], row(name, value)].sort((a, b) => a.name.localeCompare(b.name)) }));
        return Promise.resolve(null);
      },
      onUpdate: (name, value) => {
        patchRunner(id, (r) => ({ [key]: r[key].map((e) => (e.name === name ? row(name, value) : e)) }));
        return Promise.resolve(null);
      },
      onRemove: (name) => {
        patchRunner(id, (r) => ({ [key]: r[key].filter((e) => e.name !== name) }));
        return Promise.resolve(null);
      },
    };
  };

  const scriptOf = (r: ProtoRunner): RunnerSetupScriptProps => {
    const latest = r.versions[0];
    return {
      runnerName: r.name,
      script: latest
        ? { version: latest.version, body: setupScript, savedBy: latest.author, savedAgo: latest.ago }
        : null,
      plugins: { plugins: setupPlugins.planned },
      versions: r.versions,
      ...(latest && {
        lastTest: {
          result: 'passed' as const,
          matchesSaved: latest.ago !== 'just now',
          summary:
            latest.ago === 'just now'
              ? `Passed on version ${Math.max(1, latest.version - 1)}. Test again to check the new version.`
              : 'Today 14:22 by kim-hale, 2m 41s. Clone, 2 plugins installed, 1 blocked, setup exited 0.',
        },
      }),
      onSave: (_body, note) =>
        patchRunner(r.id, (cur) => ({
          versions: [
            { version: (cur.versions[0]?.version ?? 0) + 1, author: 'you', ago: 'just now', ...(note && { note }) },
            ...cur.versions,
          ],
        })),
    };
  };

  const runnersPage = (
    <DeskRunners
      // Remounted after a General save, so the form starts from the saved values.
      key={saveCount}
      frame={deskFrame}
      runners={listItems}
      activeId={active?.id}
      onSelect={(id) => openRunner(id, tab)}
      tab={tab}
      onTabChange={setTab}
      permissions={{ update: true, duplicate: true, resize: true }}
      {...(active && {
        general: {
          id: active.id,
          name: active.name,
          description: active.description,
          isDefault: active.isDefault,
          size: active.size,
          maximum: PROJECT_MAXIMUM,
          usage: runnerUsageText(usersOf(active.id).length),
        },
        environment: { variables: envGroup('variables'), secrets: envGroup('secrets') },
        script: scriptOf(active),
      })}
      generalErrors={generalErrors}
      onSaveGeneral={saveGeneral}
      onNew={() => setDialog({ kind: 'new' })}
      onDuplicate={() => setDialog({ kind: 'duplicate' })}
      onDelete={() => setDialog({ kind: 'delete' })}
      {...((dialog?.kind === 'new' || dialog?.kind === 'duplicate') && {
        runnerDialog: {
          mode: dialog.kind,
          ...(dialog.kind === 'duplicate' && active && { sourceName: active.name }),
          limitReached: runners.length >= MAX_RUNNERS,
          ...(dialogError && { nameError: dialogError }),
          onCancel: () => {
            setDialog(null);
            setDialogError(undefined);
          },
          onSubmit: createRunner,
        },
      })}
      deleteDialog={deleteDialog()}
    />
  );

  const visibleRules = spawnerTab === 'all' ? rules : rules.filter((r) => (r.trigger ?? 'command') === spawnerTab);
  const formRunner = form?.runnerId ? runners.find((r) => r.id === form.runnerId) : undefined;
  const closeForm = () => setForm(null);
  const saveForm = () => {
    if (!form) return;
    if (form.runnerId !== null && !formRunner) {
      setForm({
        ...form,
        error: 'This runner no longer exists. Pick another runner or the project default before you save.',
      });
      return;
    }
    const id = form.id ?? `proto-s${Date.now()}`;
    setRules((all) =>
      form.id
        ? all.map((r) => (r.id === form.id ? { ...r, ...form.draft } : r))
        : [...all, { ...form.draft, id, stats: 'No runs yet' }],
    );
    setPicks((all) => ({ ...all, [id]: form.runnerId }));
    setForm(null);
  };

  const spawnersPage = (
    <DeskRules
      frame={deskFrame}
      rules={visibleRules}
      tab={spawnerTab}
      onTab={(next) => setSpawnerTab(next as SpawnerTab)}
      skills={skills.map((s) => s.name)}
      maxRunsPerTicket={agentSettings.maxRunsPerTicket}
      onRunNow={() => undefined}
      onToggle={(id, enabled) => setRules((all) => all.map((r) => (r.id === id ? { ...r, enabled } : r)))}
      onCreate={() => setForm({ id: null, draft: blankDraft(), runnerId: null })}
      onEdit={(id) => {
        const rule = rules.find((r) => r.id === id);
        if (rule) setForm({ id, draft: draftOf(rule), runnerId: picks[id] ?? null });
      }}
      onClose={closeForm}
      {...(form?.id && { editingId: form.id })}
      {...(form && {
        form: (
          <SpawnerPaneWhere
            title={form.id ? 'Edit spawner' : 'New spawner'}
            value={form.draft}
            skills={skills.map((s) => s.name)}
            modelField={modelField}
            timeZones={scheduleTimeZones}
            defaultTimeZone="Asia/Saigon"
            agents={ruleAgentOptions}
            defaultAgentName="Claude"
            {...(form.draft.trigger === 'schedule' && {
              nextRuns: { kind: 'valid' as const, times: weeklyNextRuns, timeZone: 'Asia/Saigon' },
            })}
            onChange={(draft) => setForm({ ...form, draft })}
            onClose={closeForm}
            onSave={saveForm}
            {...(form.id && {
              onDelete: () => {
                setRules((all) => all.filter((r) => r.id !== form.id));
                closeForm();
              },
            })}
            where={{
              runners: whereOptions,
              state: 'ready',
              value: form.runnerId,
              ...(form.runnerId && { currentName: formRunner?.name ?? 'Deleted runner' }),
              ...(form.error && { error: form.error }),
              onChange: (runnerId) => setForm({ ...form, runnerId, error: undefined }),
            }}
          />
        ),
      })}
    />
  );

  return (
    <div onClickCapture={onLinkClick}>
      <ShellFrame
        height={900}
        fill
        menuModel={menuFor(page)}
        topBar={{
          user,
          crumbs: [{ label: page === 'runners' ? 'Runners' : 'Spawners' }],
          org: harborOrg,
          projectName: projects[0]!.name,
          projectMenu: projectSwitchFixtures.ready,
        }}
      >
        {page === 'runners' ? runnersPage : spawnersPage}
      </ShellFrame>
    </div>
  );
}
