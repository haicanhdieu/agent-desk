import type { ReactNode } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import type {
  PlatformOrgAllocationRow,
  PlatformResourcePool,
  ProjectAllocationRow,
  ResourceFigures,
} from '@agentdesk/contracts';
import type { AllocationTableProps, AllocationTableRow, AllocationValue, ReviewChange } from '@/components';
import { formatCores, formatGb } from '@/features/resources/format';
import {
  orgResourceFixtures,
  platformAllocationFixtures,
  platformMenuFixture,
  projectAllocationFixtures,
  resourcePoolFixtures,
  user,
} from '@/mocks';
import {
  OrgResources as OrgResourcesScreen,
  type OrgResourcesProps,
  type OrgResourcesReadyState,
} from './OrgResources';
import {
  PlatformCapacity as PlatformCapacityScreen,
  type PlatformCapacityProps,
  type PlatformCapacityReadyState,
} from './PlatformCapacity';
import { OrgShellFrame } from './orgShellFrame';
import { platformScope } from './platformShellFrame';
import { ShellFrame } from './shellFrame';
import { viewport } from './viewports';

type AllocationErrors = AllocationTableProps['errors'][string];

const noop = () => undefined;

const meta = {
  title: 'Screens/Resources',
  parameters: { layout: 'fullscreen' },
  globals: viewport(1440, 900),
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

// The Capacity and Resources pages are drawn without a current menu item until the navigation task adds them.

function PlatformFrame({ children, sideMenu = true }: { children: ReactNode; sideMenu?: boolean }) {
  return (
    <ShellFrame
      height={900}
      {...(sideMenu && { menuModel: platformMenuFixture })}
      menuMode={sideMenu ? undefined : 'none'}
      topBar={{ user, crumbs: [{ label: 'Capacity' }], org: platformScope() }}
    >
      {children}
    </ShellFrame>
  );
}

function OrgFrame({ children, viewer = 'owner' }: { children: ReactNode; viewer?: 'owner' | 'member' }) {
  return (
    <OrgShellFrame viewer={viewer} page={null} crumbs={[{ label: 'Resources' }]}>
      {children}
    </OrgShellFrame>
  );
}

// Fixture views

const orgRow = (r: PlatformOrgAllocationRow): AllocationTableRow => ({
  id: r.orgId,
  name: r.orgName,
  limits: r.limits,
  reserved: r.reserved,
  borrowed: r.borrowed,
});
const projectRow = (r: ProjectAllocationRow): AllocationTableRow => ({
  id: r.projectId,
  name: r.projectName,
  limits: r.limits,
  reserved: r.figures.reserved,
  borrowed: r.figures.borrowed,
});

const orgRows = platformAllocationFixtures.rows.map(orgRow);
const noLimitsOrgRows = platformAllocationFixtures.noLimits.map(orgRow);
const projectRows = projectAllocationFixtures.rows.map(projectRow);
const noLimitsProjectRows = projectAllocationFixtures.noLimits.map(projectRow);

const poolFigures = (pool: PlatformResourcePool): ResourceFigures => ({
  cpu: { ...pool.figures.cpu, maximum: pool.figures.cpu.maximum ?? 0 },
  memory: { ...pool.figures.memory, maximum: pool.figures.memory.maximum ?? 0 },
});

const text = (cpu: number, memory: number) => `${formatCores(cpu)} CPU · ${formatGb(memory)} GB`;

/** The budget line of a table: the guaranteed sum of every row (edited rows as edited) of the total. */
function footer(
  rows: AllocationTableRow[],
  staged: Record<string, AllocationValue>,
  total: { cpu: number; memory: number },
) {
  const sum = (pick: (l: AllocationValue) => number) => rows.reduce((n, r) => n + pick(staged[r.id] ?? r.limits), 0);
  return {
    used: text(
      sum((l) => l.cpu.guaranteed),
      sum((l) => l.memory.guaranteed),
    ),
    total: text(total.cpu, total.memory),
  };
}

const limits = (cg: number, cm: number, mg: number, mm: number): AllocationValue => ({
  cpu: { guaranteed: cg * 1000, maximum: cm * 1000 },
  memory: { guaranteed: mg * 1024, maximum: mm * 1024 },
});

const [harbor, northwind, riverside, acme] = orgRows;
const [invoicerApi, invoicerWeb, docsSite, billingJobs] = projectRows;
if (!harbor || !northwind || !riverside || !acme || !invoicerApi || !invoicerWeb || !docsSite || !billingJobs) {
  throw new Error('resource fixtures lost a row');
}

// Capacity

const poolTotal = (pool: PlatformResourcePool) => ({
  cpu: pool.figures.cpu.maximum ?? 0,
  memory: pool.figures.memory.maximum ?? 0,
});

function capacityReady(
  over: Partial<PlatformCapacityReadyState> & { pool?: PlatformResourcePool } = {},
): PlatformCapacityReadyState {
  const { pool = resourcePoolFixtures.ready, ...rest } = over;
  const rows = rest.rows ?? orgRows;
  const staged = rest.staged ?? {};
  return {
    kind: 'ready',
    summary: { figures: poolFigures(pool), state: 'ready', onRetry: noop },
    rows,
    staged,
    errors: {},
    footer: footer(rows, staged, poolTotal(pool)),
    readOnly: false,
    platformUnset: false,
    overAllocated: pool.overAllocated,
    saving: false,
    ...rest,
  };
}

const capacity = (
  state: PlatformCapacityProps['state'],
  extra: Partial<PlatformCapacityProps> = {},
  sideMenu = true,
) => (
  <PlatformFrame sideMenu={sideMenu}>
    <PlatformCapacityScreen
      state={state}
      onChange={noop}
      onReview={noop}
      onDiscard={noop}
      onConfirm={noop}
      onCancelReview={noop}
      {...extra}
    />
  </PlatformFrame>
);

/** Two organizations edited: Riverside raised and Acme given its first limits. */
const twoEdits: Record<string, AllocationValue> = {
  [riverside.id]: limits(10, 16, 40, 64),
  [acme.id]: limits(4, 8, 16, 32),
};
const oneEdit: Record<string, AllocationValue> = { [acme.id]: twoEdits[acme.id] ?? limits(4, 8, 16, 32) };

const changesOf = (staged: Record<string, AllocationValue>): ReviewChange[] =>
  orgRows.flatMap((r) => {
    const after = staged[r.id];
    return after ? [{ id: r.id, name: r.name, before: r.limits, after }] : [];
  });

const reviewOf = (staged: Record<string, AllocationValue>) => ({
  changes: changesOf(staged),
  budget: footer(orgRows, staged, poolTotal(resourcePoolFixtures.ready)),
});

export const PlatformCapacity: Story = {
  name: 'Capacity, platform pool and organization limits',
  render: () => capacity(capacityReady()),
};
export const PlatformCapacityEmpty: Story = {
  name: 'Capacity, no organizations yet',
  render: () => capacity(capacityReady({ rows: [], footer: null })),
};
export const PlatformCapacityLoading: Story = {
  name: 'Capacity, loading',
  render: () => capacity({ kind: 'loading' }),
};
export const PlatformCapacityError: Story = {
  name: 'Capacity, failed to load',
  render: () => capacity({ kind: 'error', requestId: 'req_01JD7Q3M8V2K', onRetry: noop }),
};
export const PlatformCapacityForbidden: Story = {
  name: 'Capacity, no access (not a platform admin): no side menu',
  render: () => capacity({ kind: 'forbidden' }, {}, false),
};
export const PlatformCapacityStaged: Story = {
  name: 'Capacity, edited rows not saved yet',
  render: () => capacity(capacityReady({ staged: twoEdits })),
};
export const PlatformCapacityReview: Story = {
  name: 'Capacity, review changes',
  render: () => capacity(capacityReady({ staged: twoEdits }), { review: reviewOf(twoEdits) }),
};
export const PlatformCapacityReviewOne: Story = {
  name: 'Capacity, review one changed organization',
  render: () => capacity(capacityReady({ staged: oneEdit }), { review: reviewOf(oneEdit) }),
};
export const PlatformCapacitySaving: Story = {
  name: 'Capacity, saving',
  render: () => capacity(capacityReady({ staged: twoEdits, saving: true })),
};
export const PlatformCapacitySaved: Story = {
  name: 'Capacity, saved',
  render: () =>
    capacity(
      capacityReady({
        notice: {
          title: 'Capacity saved',
          detail: 'Applies to new runs. Running runs keep their reservation.',
          onDismiss: noop,
        },
      }),
    ),
};
export const PlatformCapacitySaveFailed: Story = {
  name: 'Capacity, save failed: nothing applied, entries kept',
  render: () =>
    capacity(
      capacityReady({
        staged: twoEdits,
        formError: { title: 'Could not save. Nothing was applied.', detail: 'Your entries are kept. Try again.' },
      }),
    ),
};
export const PlatformCapacityStale: Story = {
  name: 'Capacity, another admin saved first',
  render: () => capacity(capacityReady({ staged: twoEdits, stale: { onReload: noop } })),
};

const fieldErrors: Record<string, AllocationErrors> = {
  [northwind.id]: { cpuGuaranteed: 'Guaranteed is larger than Maximum' },
  [riverside.id]: { memoryGuaranteed: 'Guaranteed is larger than Maximum' },
  [acme.id]: {
    cpuMaximum: 'Maximum is larger than the platform capacity',
    memoryGuaranteed: 'Guarantees add up to more than the platform capacity',
  },
};
const errorEdits: Record<string, AllocationValue> = {
  [northwind.id]: limits(30, 24, 48, 96),
  [riverside.id]: limits(8, 16, 80, 64),
  [acme.id]: limits(4, 80, 200, 32),
};
export const PlatformCapacityFieldErrors: Story = {
  name: 'Capacity, field errors: nothing is saved',
  render: () => capacity(capacityReady({ staged: errorEdits, errors: fieldErrors })),
};
export const PlatformCapacityOverAllocated: Story = {
  name: 'Capacity, over-allocated: the total is below the guarantees',
  render: () =>
    capacity(
      capacityReady({
        pool: resourcePoolFixtures.overAllocated,
        staged: { [northwind.id]: limits(8, 24, 32, 96) },
      }),
    ),
};
export const PlatformCapacityUnset: Story = {
  name: 'Capacity, platform total not set',
  render: () =>
    capacity(
      capacityReady({
        pool: resourcePoolFixtures.unset,
        rows: noLimitsOrgRows,
        platformUnset: true,
        summary: { figures: null, state: 'unset', onRetry: noop },
      }),
    ),
};
export const PlatformCapacityUnsetFieldErrors: Story = {
  name: 'Capacity, platform total not set: a guarantee above 0 is refused',
  render: () =>
    capacity(
      capacityReady({
        pool: resourcePoolFixtures.unset,
        rows: noLimitsOrgRows,
        platformUnset: true,
        summary: { figures: null, state: 'unset', onRetry: noop },
        staged: { [acme.id]: limits(4, 8, 16, 32) },
        errors: {
          [acme.id]: {
            cpuGuaranteed: 'Set the platform capacity first',
            memoryGuaranteed: 'Set the platform capacity first',
          },
        },
      }),
    ),
};
export const PlatformCapacityReadOnly: Story = {
  name: 'Capacity, read-only: no edit controls',
  render: () => capacity(capacityReady({ readOnly: true })),
};
export const PlatformCapacityNoLimits: Story = {
  name: 'Capacity, every organization at 0 and 0',
  render: () => capacity(capacityReady({ rows: noLimitsOrgRows })),
};

// Resources

function resourcesReady(
  over: Partial<OrgResourcesReadyState> & { figures?: ResourceFigures } = {},
): OrgResourcesReadyState {
  const { figures = orgResourceFixtures.ready, ...rest } = over;
  const rows = rest.rows ?? projectRows;
  const staged = rest.staged ?? {};
  return {
    kind: 'ready',
    summary: { figures, state: 'ready', onRetry: noop },
    rows,
    staged,
    errors: {},
    footer: footer(rows, staged, { cpu: figures.cpu.guaranteed, memory: figures.memory.guaranteed }),
    readOnly: false,
    platformUnset: false,
    noLimits: false,
    atCapacity: false,
    overReserved: false,
    saving: false,
    ...rest,
  };
}

const resources = (state: OrgResourcesProps['state'], viewer: 'owner' | 'member' = 'owner') => (
  <OrgFrame viewer={viewer}>
    <OrgResourcesScreen state={state} onChange={noop} onSave={noop} onDiscard={noop} />
  </OrgFrame>
);

const projectEdits: Record<string, AllocationValue> = {
  [docsSite.id]: limits(2, 4, 8, 16),
  [billingJobs.id]: limits(0, 24, 0, 96),
};

export const OrgResources: Story = {
  name: 'Resources, organization figures and project limits',
  render: () => resources(resourcesReady()),
};
export const OrgResourcesEmpty: Story = {
  name: 'Resources, no projects yet',
  render: () => resources(resourcesReady({ rows: [], footer: null })),
};
export const OrgResourcesLoading: Story = {
  name: 'Resources, loading',
  render: () => resources({ kind: 'loading' }),
};
export const OrgResourcesError: Story = {
  name: 'Resources, failed to load',
  render: () => resources({ kind: 'error', requestId: 'req_01JD7Q3M8V2K', onRetry: noop }),
};
export const OrgResourcesForbidden: Story = {
  name: 'Resources, no access (member or viewer)',
  render: () => resources({ kind: 'forbidden' }, 'member'),
};
export const OrgResourcesStaged: Story = {
  name: 'Resources, edited rows not saved yet',
  render: () => resources(resourcesReady({ staged: projectEdits })),
};
export const OrgResourcesSaving: Story = {
  name: 'Resources, saving',
  render: () => resources(resourcesReady({ staged: projectEdits, saving: true })),
};
export const OrgResourcesSaved: Story = {
  name: 'Resources, saved',
  render: () =>
    resources(
      resourcesReady({
        notice: {
          title: 'Project limits saved',
          detail: 'Applies to new runs. Running runs keep their reservation.',
          onDismiss: noop,
        },
      }),
    ),
};
export const OrgResourcesStale: Story = {
  name: 'Resources, another admin saved first',
  render: () => resources(resourcesReady({ staged: projectEdits, stale: { onReload: noop } })),
};
export const OrgResourcesFieldErrors: Story = {
  name: 'Resources, field errors: nothing is saved',
  render: () =>
    resources(
      resourcesReady({
        staged: { [invoicerApi.id]: limits(8, 30, 32, 32), [docsSite.id]: limits(12, 4, 8, 16) },
        errors: {
          [invoicerApi.id]: { cpuMaximum: "Maximum is larger than this organization's maximum" },
          [docsSite.id]: {
            cpuGuaranteed: 'Guaranteed is larger than Maximum',
            memoryGuaranteed: "Guarantees add up to more than this organization's guarantee",
          },
        },
      }),
    ),
};
export const OrgResourcesReadOnly: Story = {
  name: 'Resources, read-only: no edit controls',
  render: () => resources(resourcesReady({ readOnly: true })),
};
export const OrgResourcesAtCapacity: Story = {
  name: 'Resources, at the organization maximum (warn)',
  render: () => resources(resourcesReady({ figures: orgResourceFixtures.atCapacity, atCapacity: true })),
};
export const OrgResourcesOverReserved: Story = {
  name: 'Resources, limits lowered below what is reserved',
  render: () => resources(resourcesReady({ figures: orgResourceFixtures.overReserved, overReserved: true })),
};
export const OrgResourcesNoLimits: Story = {
  name: 'Resources, the organization has no limits set yet',
  render: () =>
    resources(
      resourcesReady({
        figures: orgResourceFixtures.empty,
        rows: noLimitsProjectRows,
        noLimits: true,
        summary: { figures: null, state: 'empty', onRetry: noop },
      }),
    ),
};
export const OrgResourcesPlatformUnset: Story = {
  name: 'Resources, platform total not set',
  render: () => resources(resourcesReady({ platformUnset: true })),
};
