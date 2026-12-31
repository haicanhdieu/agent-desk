import { useState } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import {
  PROJECT_MAXIMUM,
  deskFrame,
  longNameRunnerFixture,
  runnerById,
  runnerIds,
  runnerListItems,
  runnerListItemsLongName,
  runnerSpawnerNames,
  runnerUsageText,
  setupPlugins,
  setupScript,
  setupVersions,
} from '@/mocks';
import {
  DeskRunners,
  type DeskRunnersProps,
  type RunnerGeneralView,
  type RunnerPaneTab,
  type RunnerPermissions,
} from './DeskRunners';
import { DeskSetupEnvironment, type DeskSetupEnvironmentProps } from './DeskSetupEnvironment';
import { ProjectShellFrame } from './projectShellFrame';
import { expectShellOwnedPage, headerActions } from '@/test/shellAssert';

const GB = 1024;
const admin: RunnerPermissions = { update: true, duplicate: true, resize: true };
const noop = () => undefined;

const generalOf = (id: string, maximum: RunnerGeneralView['maximum'] = PROJECT_MAXIMUM): RunnerGeneralView => {
  const runner = runnerById(id);
  return {
    id: runner.id,
    name: runner.name,
    description: runner.description ?? '',
    isDefault: runner.isDefault,
    size: runner.effectiveSize,
    maximum,
    usage: runnerUsageText(runner.usage.rules),
  };
};
const propsFor = (id: string = runnerIds.default, over: Partial<DeskRunnersProps> = {}): DeskRunnersProps => ({
  frame: deskFrame,
  runners: runnerListItems,
  activeId: id,
  tab: 'general',
  permissions: admin,
  general: generalOf(id),
  ...over,
});
const open = (id?: string, over: Partial<DeskRunnersProps> = {}) => render(<DeskRunners {...propsFor(id, over)} />);

const pane = () => screen.getByRole('heading', { level: 2, name: /./ }).closest('div')!.parentElement!;
const box = (name: string) => screen.getByRole('checkbox', { name });
const DEFAULT_BOX = 'Use as the project default';
const SAVE = 'Save changes';

describe('DeskRunners page', () => {
  it('BR-5: the open runner has General, Environment, Network access and Setup script tabs', () => {
    open();
    const tabs = within(screen.getByRole('tablist', { name: 'Runner sections' })).getAllByRole('tab');
    expect(tabs.map((t) => t.textContent)).toEqual(['General', 'Environment', 'Network access', 'Setup script']);
    expect(screen.getByRole('tab', { name: 'General' })).toHaveAttribute('aria-selected', 'true');
  });

  it('reports the chosen tab', async () => {
    const onTabChange = vi.fn<(tab: RunnerPaneTab) => void>();
    open(undefined, { onTabChange });
    await userEvent.click(screen.getByRole('tab', { name: 'Setup script' }));
    expect(onTabChange).toHaveBeenCalledWith('script');
  });

  it('the list opens the runner a person picks', async () => {
    const onSelect = vi.fn();
    open(undefined, { onSelect });
    await userEvent.click(screen.getByRole('link', { name: /Large build/ }));
    expect(onSelect).toHaveBeenCalledWith(runnerIds.largeBuild);
  });

  it('BR-6: a runner just created is open on General with its h2 ready to take focus', () => {
    open(runnerIds.largeBuild);
    expect(screen.getByRole('tab', { name: 'General' })).toHaveAttribute('aria-selected', 'true');
    const h2 = screen.getByRole('heading', { level: 2, name: 'Large build' });
    expect(h2).toHaveAttribute('tabindex', '-1');
    h2.focus();
    expect(h2).toHaveFocus();
  });

  it('BR-6: New runner opens the New runner dialog; Create runner sends the typed name', async () => {
    const onSubmit = vi.fn();
    const onNew = vi.fn();
    const { rerender } = open(undefined, { onNew });
    await userEvent.click(screen.getByRole('button', { name: 'New runner' }));
    expect(onNew).toHaveBeenCalledOnce();
    rerender(<DeskRunners {...propsFor(undefined, { runnerDialog: { mode: 'new', onCancel: noop, onSubmit } })} />);
    const dialog = screen.getByRole('dialog', { name: 'New runner' });
    await userEvent.type(within(dialog).getByRole('textbox'), 'Smoke');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create runner' }));
    expect(onSubmit).toHaveBeenCalledWith('Smoke');
  });

  it('BR-8: a refused name shows its message in the dialog and keeps the typed name', () => {
    open(undefined, {
      runnerDialog: {
        mode: 'new',
        initialName: 'LARGE BUILD',
        nameError: 'Another runner in this project is called Large build.',
        onCancel: noop,
        onSubmit: noop,
      },
    });
    const dialog = screen.getByRole('dialog', { name: 'New runner' });
    expect(within(dialog).getByText('Another runner in this project is called Large build.')).toBeInTheDocument();
    expect(within(dialog).getByRole('textbox')).toHaveValue('LARGE BUILD');
  });

  it('BR-43: loading shows busy rows and no tabs', () => {
    const { container } = open(undefined, { loading: true });
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(screen.queryByRole('tab')).toBeNull();
  });

  it('BR-43: a load error shows the problem and Retry calls onRetry', async () => {
    const onRetry = vi.fn();
    open(undefined, { loadError: { title: 'The server did not answer.', requestId: 'req_01JF8R2N4Q' }, onRetry });
    expect(screen.getByRole('alert')).toHaveTextContent('The server did not answer.');
    expect(screen.getByText(/req_01JF8R2N4Q/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledOnce();
    expect(screen.queryByRole('tab')).toBeNull();
  });

  it('with no runners shows the empty state with New runner for a person who may create', () => {
    open(undefined, { runners: [], activeId: undefined, general: undefined });
    expect(screen.getByRole('heading', { name: 'No runners yet' })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'New runner' }).length).toBeGreaterThan(0);
  });

  it('a long runner name stays in the pane head with its full name as the title', () => {
    open(longNameRunnerFixture.id, {
      runners: runnerListItemsLongName,
      general: {
        ...generalOf(runnerIds.default),
        id: longNameRunnerFixture.id,
        name: longNameRunnerFixture.name,
        isDefault: false,
      },
    });
    expect(screen.getByRole('heading', { level: 2, name: longNameRunnerFixture.name })).toHaveAttribute(
      'title',
      longNameRunnerFixture.name,
    );
  });

  describe('pane header (BR-59)', () => {
    it('offers only Duplicate and Delete runner, on the default runner and on another one', () => {
      for (const id of [runnerIds.default, runnerIds.largeBuild]) {
        const { unmount } = open(id);
        const head = screen.getByRole('heading', { level: 2 }).parentElement!.parentElement!;
        expect(
          within(head)
            .getAllByRole('button')
            .map((b) => b.textContent),
        ).toEqual(['Duplicate', 'Delete runner']);
        expect(screen.queryByRole('button', { name: /make default/i })).toBeNull();
        unmount();
      }
    });

    it('Duplicate and Delete runner call their handlers', async () => {
      const onDuplicate = vi.fn();
      const onDelete = vi.fn();
      open(runnerIds.largeBuild, { onDuplicate, onDelete });
      await userEvent.click(screen.getByRole('button', { name: 'Duplicate' }));
      await userEvent.click(screen.getByRole('button', { name: 'Delete runner' }));
      expect(onDuplicate).toHaveBeenCalledOnce();
      expect(onDelete).toHaveBeenCalledOnce();
    });

    it('Duplicate needs setup:update and secret:update, and does not need project:update', () => {
      const { rerender } = open(undefined, { permissions: { update: true, duplicate: true, resize: false } });
      expect(screen.getByRole('button', { name: 'Duplicate' })).toBeInTheDocument();
      rerender(
        <DeskRunners {...propsFor(undefined, { permissions: { update: true, duplicate: false, resize: true } })} />,
      );
      expect(screen.queryByRole('button', { name: 'Duplicate' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Delete runner' })).toBeInTheDocument();
    });

    it('without setup:update there is no New runner and no Delete runner', () => {
      open(undefined, { permissions: { update: false, duplicate: false, resize: false } });
      expect(screen.queryByRole('button', { name: 'New runner' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Delete runner' })).toBeNull();
    });

    it('the Duplicate dialog starts from "<name> copy" and sends the typed name', async () => {
      const onSubmit = vi.fn();
      open(runnerIds.largeBuild, {
        runnerDialog: { mode: 'duplicate', sourceName: 'Large build', onCancel: noop, onSubmit },
      });
      const dialog = screen.getByRole('dialog', { name: 'Duplicate Large build' });
      expect(within(dialog).getByRole('textbox')).toHaveValue('Large build copy');
      await userEvent.click(within(dialog).getByRole('button', { name: /^Duplicate|Create/ }));
      expect(onSubmit).toHaveBeenCalledWith('Large build copy');
    });

    it('the delete dialog confirms with the name and calls onDelete or onKeep', async () => {
      const onDelete = vi.fn();
      const onKeep = vi.fn();
      open(runnerIds.triage, { deleteDialog: { state: 'confirm', name: 'Triage', onKeep, onDelete } });
      const dialog = screen.getByRole('dialog');
      expect(within(dialog).getAllByText(/Triage/).length).toBeGreaterThan(0);
      await userEvent.click(within(dialog).getByRole('button', { name: /^Keep/ }));
      expect(onKeep).toHaveBeenCalledOnce();
    });

    it('the delete refusal names the spawners that pick the runner', () => {
      open(runnerIds.largeBuild, {
        deleteDialog: {
          state: 'blockedSpawners',
          name: 'Large build',
          spawners: { count: 1, names: runnerSpawnerNames.slice(0, 1) },
          onKeep: noop,
          onDelete: noop,
        },
      });
      expect(within(screen.getByRole('dialog')).getByText(new RegExp(runnerSpawnerNames[0]!))).toBeInTheDocument();
    });
  });

  describe('General form', () => {
    it('BR-56: on the default runner the box is checked and disabled, with its help', () => {
      open(runnerIds.default);
      expect(box(DEFAULT_BOX)).toBeChecked();
      expect(box(DEFAULT_BOX)).toBeDisabled();
      expect(screen.getByText('Make another runner the default to change this.')).toBeInTheDocument();
    });

    it('BR-56: on another runner the box is unticked, ticking it enables Save changes and Cancel resets it', async () => {
      open(runnerIds.largeBuild);
      expect(box(DEFAULT_BOX)).not.toBeChecked();
      expect(screen.queryByText('Make another runner the default to change this.')).toBeNull();
      expect(screen.getByRole('button', { name: SAVE })).toBeDisabled();
      await userEvent.click(box(DEFAULT_BOX));
      expect(box(DEFAULT_BOX)).toBeChecked();
      expect(screen.getByRole('button', { name: SAVE })).toBeEnabled();
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(box(DEFAULT_BOX)).not.toBeChecked();
      expect(screen.getByRole('button', { name: SAVE })).toBeDisabled();
    });

    it('Save changes sends the typed fields and whether to make the runner the default', async () => {
      const onSaveGeneral = vi.fn();
      open(runnerIds.largeBuild, { onSaveGeneral });
      const name = screen.getByRole('textbox', { name: 'Name' });
      await userEvent.clear(name);
      await userEvent.type(name, '  Big build ');
      await userEvent.click(box(DEFAULT_BOX));
      await userEvent.click(screen.getByRole('button', { name: SAVE }));
      expect(onSaveGeneral).toHaveBeenCalledWith({
        name: 'Big build',
        description: 'Full .NET build and the e2e suite.',
        size: { cpuMillicores: 4000, memoryMiB: 8 * GB },
        makeDefault: true,
      });
    });

    it('a blank name is refused on the form before anything is sent', async () => {
      const onSaveGeneral = vi.fn();
      open(runnerIds.largeBuild, { onSaveGeneral });
      await userEvent.clear(screen.getByRole('textbox', { name: 'Name' }));
      await userEvent.click(screen.getByRole('button', { name: SAVE }));
      expect(screen.getByRole('textbox', { name: 'Name' })).toHaveAttribute('aria-invalid', 'true');
      expect(screen.getByText('Give the runner a name.')).toBeInTheDocument();
      expect(onSaveGeneral).not.toHaveBeenCalled();
    });

    it('BR-58: a make-default failure shows the Banner, keeps the saved values and keeps the box ticked', () => {
      open(runnerIds.largeBuild, {
        generalDraft: { makeDefault: true },
        generalError: 'Large build could not be made the default runner.',
      });
      expect(screen.getByRole('alert')).toHaveTextContent('Large build could not be made the default runner.');
      expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Large build');
      expect(box(DEFAULT_BOX)).toBeChecked();
      expect(screen.getByRole('button', { name: SAVE })).toBeEnabled();
    });

    it('BR-58: a form problem with no field shows as a Banner', () => {
      open(runnerIds.largeBuild, { generalError: 'The server did not answer.' });
      expect(screen.getByRole('alert')).toHaveTextContent('The server did not answer.');
    });

    it('BR-8: a refused save shows its Name error and the size errors on the CPU and memory boxes', () => {
      open(runnerIds.largeBuild, {
        generalDraft: { name: 'Triage', size: { cpuMillicores: 16000, memoryMiB: 0 } },
        generalErrors: {
          name: 'Another runner in this project is called Triage.',
          cpu: "Runner size is larger than this project's maximum",
          memory: 'Enter a size above 0.',
        },
      });
      const name = screen.getByRole('textbox', { name: 'Name' });
      expect(name).toHaveValue('Triage');
      expect(name).toHaveAttribute('aria-invalid', 'true');
      expect(name).toHaveAccessibleDescription(
        expect.stringContaining('Another runner in this project is called Triage.'),
      );
      expect(screen.getByLabelText('CPU (cores)')).toHaveAccessibleDescription(
        expect.stringContaining("Runner size is larger than this project's maximum"),
      );
      expect(screen.getByLabelText('Memory (GB)')).toHaveAccessibleDescription(
        expect.stringContaining('Enter a size above 0.'),
      );
    });

    it('a description over 200 characters is refused on the form', async () => {
      const onSaveGeneral = vi.fn();
      open(runnerIds.largeBuild, { onSaveGeneral, generalDraft: { description: 'x'.repeat(201) } });
      expect(screen.getByText('Use 200 characters or fewer.')).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: SAVE }));
      expect(onSaveGeneral).not.toHaveBeenCalled();
    });

    it('while saving, Save changes is busy and the fields and the box are disabled', () => {
      open(runnerIds.largeBuild, { generalDraft: { description: 'Changed.' }, generalSaving: true });
      expect(screen.getByRole('button', { name: SAVE })).toBeDisabled();
      expect(screen.getByRole('button', { name: SAVE })).toHaveAttribute('aria-busy', 'true');
      expect(screen.getByRole('textbox', { name: 'Name' })).toBeDisabled();
      expect(box(DEFAULT_BOX)).toBeDisabled();
    });

    it('BR-60: without setup:update and project:update the form, the box included, is read-only', () => {
      open(runnerIds.default, {
        permissions: { update: false, duplicate: false, resize: false },
        general: generalOf(runnerIds.default, null),
      });
      expect(screen.getByRole('textbox', { name: 'Name' })).toHaveAttribute('readonly');
      expect(screen.getByRole('textbox', { name: 'Description optional' })).toHaveAttribute('readonly');
      expect(box(DEFAULT_BOX)).toBeDisabled();
      expect(screen.queryByRole('button', { name: SAVE })).toBeNull();
    });

    it('BR-60: on another runner the box is disabled without setup:update', () => {
      open(runnerIds.largeBuild, { permissions: { update: false, duplicate: false, resize: true } });
      expect(box(DEFAULT_BOX)).toBeDisabled();
      expect(screen.getByLabelText('CPU (cores)')).not.toHaveAttribute('readonly');
    });

    it('BR-52: Used by equals the list row and names no spawner', () => {
      for (const id of [runnerIds.default, runnerIds.largeBuild, runnerIds.nightly]) {
        const { unmount } = open(id);
        const item = runnerListItems.find((r) => r.id === id)!;
        // The row and the pane both hold the text.
        const row = within(screen.getByRole('navigation', { name: 'Runners list' })).getAllByRole('listitem')[
          runnerListItems.indexOf(item)
        ]!;
        expect(within(row).getByText(item.usage)).toBeInTheDocument();
        expect(within(pane()).getByText(item.usage)).toBeInTheDocument();
        for (const name of runnerSpawnerNames) expect(screen.queryByText(name)).toBeNull();
        expect(screen.queryByText(/No spawner uses this runner yet/)).toBeNull();
        unmount();
      }
      open(runnerIds.default);
      expect(screen.getAllByText('Used by 5 spawners').length).toBeGreaterThan(0);
    });

    it('BR-61: a runner above the maximum can be made the default; the warning stays after the save', async () => {
      const onSaveGeneral = vi.fn();
      const warning = 'Runner size is above the project maximum. New runs on this runner will fail until you lower it.';
      const { rerender } = open(runnerIds.gpu, { onSaveGeneral });
      expect(screen.getByText(warning)).toBeInTheDocument();
      expect(box(DEFAULT_BOX)).toBeEnabled();
      await userEvent.click(box(DEFAULT_BOX));
      await userEvent.click(screen.getByRole('button', { name: SAVE }));
      expect(onSaveGeneral).toHaveBeenCalledWith(expect.objectContaining({ makeDefault: true }));
      const gpu = runnerById(runnerIds.gpu);
      rerender(
        <DeskRunners
          {...propsFor(runnerIds.gpu, {
            runners: runnerListItems.map((r) =>
              r.id === gpu.id ? { ...r, isDefault: true } : { ...r, isDefault: false },
            ),
            general: { ...generalOf(runnerIds.gpu), isDefault: true },
          })}
        />,
      );
      expect(within(pane()).getByText('Default')).toBeInTheDocument();
      expect(screen.getByText(warning)).toBeInTheDocument();
      expect(box(DEFAULT_BOX)).toBeChecked();
      expect(box(DEFAULT_BOX)).toBeDisabled();
    });

    it('marks the default runner with the Default chip and a runner above the maximum with Above maximum', () => {
      const { unmount } = open(runnerIds.default);
      expect(screen.getAllByText('Default').length).toBeGreaterThan(1);
      unmount();
      open(runnerIds.gpu);
      expect(
        within(screen.getByRole('heading', { level: 2 }).parentElement!).getByText('Above maximum'),
      ).toBeInTheDocument();
      expect(
        within(screen.getByRole('heading', { level: 2 }).parentElement!)
          .getByText('Above maximum')
          .closest('.lbl'),
      ).toHaveClass('warn');
    });
  });

  // The size cases of the Limits tab (#367) moved here with Runner size: it is a runner's own setting now.
  describe('runner size and capacity (#367)', () => {
    const size = { cpuMillicores: 4000, memoryMiB: 16 * GB };
    const withSize = (over: Partial<RunnerGeneralView> = {}, id: string = runnerIds.largeBuild) =>
      ({ general: { ...generalOf(id), size, maximum: { cpuMillicores: 8000, memoryMiB: 32 * GB }, ...over } }) as const;

    it('shows the runner size and a read-only Runs at once', () => {
      open(runnerIds.largeBuild, withSize());
      expect(screen.getByLabelText('CPU (cores)')).toHaveValue('4');
      expect(screen.getByLabelText('Memory (GB)')).toHaveValue('16');
      const runs = screen.getByLabelText('Runs at once');
      expect(runs.tagName).toBe('OUTPUT');
      expect(runs).toHaveTextContent('2');
    });

    it('has no editable Concurrent runs field any more', () => {
      open(runnerIds.largeBuild, withSize());
      expect(screen.queryByLabelText('Concurrent runs')).toBeNull();
    });

    it('Runs at once follows the typed runner size', async () => {
      open(runnerIds.largeBuild, withSize());
      const cpu = screen.getByLabelText('CPU (cores)');
      await userEvent.clear(cpu);
      await userEvent.type(cpu, '8');
      expect(screen.getByLabelText('Runs at once')).toHaveTextContent('1');
    });

    it('Save changes sends the typed runner size in millicores and MiB', async () => {
      const onSaveGeneral = vi.fn();
      open(runnerIds.largeBuild, { ...withSize(), onSaveGeneral });
      const memory = screen.getByLabelText('Memory (GB)');
      await userEvent.clear(memory);
      await userEvent.type(memory, '8');
      await userEvent.click(screen.getByRole('button', { name: SAVE }));
      expect(onSaveGeneral).toHaveBeenCalledWith(
        expect.objectContaining({ size: { cpuMillicores: 4000, memoryMiB: 8 * GB } }),
      );
    });

    it('Save changes is disabled while a runner size box holds text that is not a number', async () => {
      open(runnerIds.largeBuild, withSize());
      const cpu = screen.getByLabelText('CPU (cores)');
      await userEvent.type(screen.getByRole('textbox', { name: 'Name' }), ' 2');
      const save = screen.getByRole('button', { name: SAVE });
      expect(save).toBeEnabled();
      await userEvent.clear(cpu);
      await userEvent.type(cpu, 'abc');
      expect(save).toBeDisabled();
      await userEvent.clear(cpu);
      await userEvent.type(cpu, '2');
      expect(save).toBeEnabled();
    });

    it('warns when the runner size is above the project maximum', () => {
      open(runnerIds.largeBuild, withSize({ size: { cpuMillicores: 16000, memoryMiB: 16 * GB } }));
      expect(
        screen.getByText(
          'Runner size is above the project maximum. New runs on this runner will fail until you lower it.',
        ),
      ).toBeInTheDocument();
    });

    it('a refused runner size shows its field error and keeps the entry', () => {
      open(runnerIds.largeBuild, {
        ...withSize(),
        generalErrors: { cpu: "Runner size is larger than this project's maximum" },
      });
      const cpu = screen.getByLabelText('CPU (cores)');
      expect(cpu).toHaveAttribute('aria-invalid', 'true');
      expect(cpu).toHaveAccessibleDescription(
        expect.stringContaining("Runner size is larger than this project's maximum"),
      );
      expect(cpu).toHaveValue('4');
    });

    it('no limits set: Runs at once is 0 with the hint', () => {
      open(runnerIds.largeBuild, withSize({ maximum: { cpuMillicores: 0, memoryMiB: 0 } }));
      expect(screen.getByLabelText('Runs at once')).toHaveTextContent('0');
      expect(screen.getAllByText(/No limits set yet/).length).toBeGreaterThan(0);
    });

    it('read-only: the runner size is not editable and the maximum is shown', () => {
      open(runnerIds.largeBuild, { ...withSize(), permissions: { update: true, duplicate: true, resize: false } });
      expect(screen.getByLabelText('CPU (cores)')).toHaveAttribute('readonly');
      expect(screen.getByLabelText('Memory (GB)')).toHaveAttribute('readonly');
    });

    it('without project:update the maximum is unknown: no Runs at once and no warning', () => {
      open(runnerIds.gpu, {
        permissions: { update: true, duplicate: true, resize: false },
        general: generalOf(runnerIds.gpu, null),
      });
      expect(screen.queryByLabelText('Runs at once')).toBeNull();
      expect(screen.queryByText(/above the project maximum/)).toBeNull();
    });
  });

  describe('tabs hold their own content', () => {
    function Tabbed() {
      const [tab, setTab] = useState<RunnerPaneTab>('general');
      return (
        <DeskRunners
          {...propsFor(runnerIds.default, {
            tab,
            onTabChange: setTab,
            environment: {
              variables: { entries: [{ name: 'DB_HOST', value: 'db.internal' }], total: 1, canWrite: true },
              secrets: { entries: [], total: 0, canWrite: true },
            },
            script: {
              runnerName: 'Default',
              script: { version: 4, body: setupScript, savedBy: 'kim-hale', savedAgo: '2 days ago' },
              plugins: { plugins: setupPlugins.planned },
              versions: setupVersions,
            },
          })}
        />
      );
    }

    it('General, Environment and Setup script each show their own panel', async () => {
      render(<Tabbed />);
      expect(screen.getByRole('textbox', { name: 'Name' })).toBeInTheDocument();
      await userEvent.click(screen.getByRole('tab', { name: 'Environment' }));
      expect(screen.getByRole('heading', { name: 'Environment variables' })).toBeInTheDocument();
      expect(screen.queryByRole('textbox', { name: 'Name' })).toBeNull();
      await userEvent.click(screen.getByRole('tab', { name: 'Setup script' }));
      expect(screen.getByRole('textbox', { name: 'Setup script' })).toBeInTheDocument();
      expect(screen.getByText('Same for every runner')).toBeInTheDocument();
    });
  });

  describe('Environment tab exposed-secrets banner', () => {
    const BANNER = 'Exposed secrets are turned off for this organization';
    const FORBIDDEN_POLICY = { policy: 'forbidden', canAddExposed: false } as const;
    const secretRow = { name: 'API_KEY', mode: 'exposed', updatedAgo: '1 day ago' } as const;
    const env = (
      secretPolicy: DeskSetupEnvironmentProps['secrets']['secretPolicy'],
      exposedSecrets?: number,
      canWrite = true,
    ) =>
      render(
        <DeskSetupEnvironment
          variables={{ entries: [], total: 0, canWrite }}
          secrets={{ entries: [secretRow], total: 1, canWrite, secretPolicy }}
          exposedSecrets={exposedSecrets}
        />,
      );

    it('env banner: Forbidden with exposed secrets shows the static error banner in the Secrets group, between the paragraph and the list', () => {
      env(FORBIDDEN_POLICY, 2);
      const group = screen.getByRole('region', { name: 'Secrets' });
      const banner = within(group).getByText(BANNER).closest('div')!.parentElement!;
      expect(banner).not.toHaveAttribute('role');
      expect(within(group).getByText(/Runs on this runner fail to start/)).toBeInTheDocument();
      const intro = within(group).getByText(/What setup scripts and the agent can read depends/);
      const list = within(group).getByText('API_KEY');
      expect(intro.compareDocumentPosition(banner) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(banner.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('env banner: no banner when the policy is Forbidden but no secret is exposed', () => {
      env(FORBIDDEN_POLICY, 0);
      expect(screen.queryByText(BANNER)).toBeNull();
    });

    it('env banner: no banner under Allowed or Owner only, however many are exposed', () => {
      const { unmount } = env({ policy: 'allowed', canAddExposed: true }, 3);
      expect(screen.queryByText(BANNER)).toBeNull();
      unmount();
      env({ policy: 'owner_only', canAddExposed: false }, 3);
      expect(screen.queryByText(BANNER)).toBeNull();
    });

    it('env banner: no banner while the policy loads, and the list still shows', () => {
      env('loading', 2);
      expect(screen.queryByText(BANNER)).toBeNull();
      expect(screen.getByText('API_KEY')).toBeInTheDocument();
    });

    it('env banner: no banner when the policy read failed, and the list still shows', () => {
      env('error', 2);
      expect(screen.queryByText(BANNER)).toBeNull();
      expect(screen.getByText('API_KEY')).toBeInTheDocument();
    });

    it('env banner: read-only shows the banner and the read-only line, without edit actions', () => {
      env(FORBIDDEN_POLICY, 1, false);
      expect(screen.getByText(BANNER)).toBeInTheDocument();
      expect(screen.getByText('You can see these but not change them.')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^Add (secret|variable)/ })).toBeNull();
    });

    it('env banner: the tab intro line is unchanged', () => {
      env(FORBIDDEN_POLICY, 1);
      expect(
        screen.getByText(
          'Every run and setup test on this runner gets these as environment variables. Runs and tests that start after you save use the new values. A running run keeps its old ones: stop its session and resume it to pick up the change.',
        ),
      ).toBeInTheDocument();
    });
  });

  describe('in the shell', () => {
    it('only the Setup script tab asks the header for the short-window layout', () => {
      const header = () => screen.getByRole('heading', { level: 1 }).closest('header');
      const { rerender } = render(<DeskRunners {...propsFor(runnerIds.default, { tab: 'script' })} />);
      expect(header()).toHaveAttribute('data-compact-when-short');
      for (const tab of ['general', 'environment', 'network'] as const) {
        rerender(<DeskRunners {...propsFor(runnerIds.default, { tab })} />);
        expect(header()).not.toHaveAttribute('data-compact-when-short');
      }
    });

    it('draws one main with the h1 Runners and New runner in the page header', () => {
      render(
        <ProjectShellFrame page="setup" fill>
          <DeskRunners {...propsFor()} />
        </ProjectShellFrame>,
      );
      const main = expectShellOwnedPage('Runners', { menu: 'Project menu' });
      expect(within(headerActions(main)).getByRole('button', { name: 'New runner' })).toBeInTheDocument();
    });
  });
});

describe('DeskRunners: Network access tab', () => {
  const network = {
    profile: 'setup' as const,
    value: { level: 'limited' as const, rules: 'example.com', packageManagers: true },
    packageManagers: [],
  };

  it('the Network access tab shows the form with its footer', () => {
    open(undefined, { tab: 'network', network });
    expect(screen.getByRole('textbox', { name: 'Allowed sites' })).toHaveValue('example.com');
    expect(screen.getByRole('button', { name: SAVE })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
  });

  it('Cancel drops the refused line together with its error', async () => {
    const ruleError = 'Line 1: "*" is not a valid rule.';
    open(undefined, { tab: 'network', network: { ...network, draft: { rules: '*' }, ruleError } });
    expect(screen.getByText(ruleError)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('textbox', { name: 'Allowed sites' })).toHaveValue('example.com');
    expect(screen.queryByText(ruleError)).toBeNull();
  });

  it('Cancel drops the failed save banner until the next save', async () => {
    const title = 'Couldn’t save the network access';
    open(undefined, { tab: 'network', network: { ...network, draft: { rules: 'other.com' }, saveError: { title } } });
    expect(screen.getByText(title)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText(title)).toBeNull();
    await userEvent.type(screen.getByRole('textbox', { name: 'Allowed sites' }), '.au');
    await userEvent.click(screen.getByRole('button', { name: SAVE }));
    expect(screen.getByText(title)).toBeInTheDocument();
  });

  it('a read-only Network access tab has no footer', () => {
    open(undefined, { tab: 'network', network: { ...network, readOnly: true } });
    expect(screen.getByText('You can see these but not change them.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: SAVE })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
  });
});
