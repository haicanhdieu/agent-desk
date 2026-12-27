import type { Meta, StoryObj } from '@storybook/react-vite';
import type { ReactNode } from 'react';
import { EmptyState, RouteLoadError, RouteSkeleton } from '@/components';
import { SetupWarningBanner } from '@/screens/DeskFrame';
import { DeskLimits, type DeskLimitsProps } from './DeskLimits';
import { ProjectShellFrame } from '@/screens/projectShellFrame';
import { viewport } from '@/screens/viewports';
import {
  deskLimits,
  limitsAllOff,
  limitsCapacity,
  limitsDraft,
  limitsEveryday,
  limitsOddValues,
  limitsPane,
} from '../mocks/limits';
import { runnerSetupWarnings } from '@/mocks';

const meta = {
  title: 'Next/limits-page-layout/Screens/Limits',
  parameters: { layout: 'fullscreen' },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

const page = (height: number, width: number, body: () => ReactNode): Story => ({
  decorators: [
    (S) => (
      <div style={{ width, height }}>
        <ProjectShellFrame page="limits" fill height={height} crumbs={[{ label: 'Limits' }]}>
          <S />
        </ProjectShellFrame>
      </div>
    ),
  ],
  globals: viewport(width, height),
  render: () => <>{body()}</>,
});
const wide = (over: Partial<DeskLimitsProps> = {}) => page(900, 1440, () => <DeskLimits {...deskLimits(over)} />);
const phone = (over: Partial<DeskLimitsProps> = {}) => page(844, 390, () => <DeskLimits {...deskLimits(over)} />);

const orgAdmin = { capacity: { ...limitsCapacity('ready'), resourcesHref: '/o/harbor-labs/settings/resources' } };
const keepGoing = { limits: { ...limitsEveryday, autoRequeue: true } };
const fromPaused = { arrival: { from: 'paused' as const, runHref: '/o/harbor-labs/p/invoicer-api/runs/424' } };
const fromTimedOut = { arrival: { from: 'timed_out' as const, runHref: '/o/harbor-labs/p/invoicer-api/runs/424' } };
const newRuns = { pane: limitsPane('fresh') };
const liveRuns = { pane: limitsPane('live') };
const savedSessions = { pane: limitsPane('saved') };
const fieldErrors = {
  pane: limitsPane('live', {
    draft: {
      ...limitsDraft(),
      timeoutSeconds: { value: '10', unit: 'days' },
      idleEndSeconds: { value: '', unit: 'minutes' },
      autoResumeMax: { on: true, value: '12' },
    },
    errors: {
      timeoutSeconds: 'Enter a time from 1 minute to 7 days.',
      idleEndSeconds: 'Enter a time from 30 seconds to 10 minutes.',
      autoResumeMax: 'Enter a whole number from 1 to 10.',
    },
  }),
};
const moreErrors = {
  pane: limitsPane('saved', {
    draft: {
      ...limitsDraft(),
      pausedKeepSeconds: { value: '30', unit: 'minutes' },
      doneKeepSeconds: { on: true, value: 'two', unit: 'hours' },
      keptDoneSessionsMax: { on: true, value: '2.5' },
    },
    errors: {
      pausedKeepSeconds: 'Enter a time from 1 hour to 30 days.',
      doneKeepSeconds: 'Enter a time from 1 minute to 7 days.',
      keptDoneSessionsMax: 'Enter a whole number, 1 or more.',
    },
  }),
};
const changed = { ...limitsDraft(), timeoutSeconds: { value: '36', unit: 'hours' as const } };
const saving = { pane: limitsPane('live', { draft: changed, canSave: true, saving: true }) };
const refused = {
  pane: limitsPane('live', {
    draft: { ...limitsDraft(), timeoutSeconds: { value: '8', unit: 'days' } },
    canSave: true,
    errors: { timeoutSeconds: 'The run time limit can be at most 7 days' },
  }),
};
const saveFailed = {
  pane: limitsPane('saved', { canSave: true, error: 'Not saved. Something went wrong. Try again.' }),
};
const leaving = {
  pane: limitsPane('live', { draft: changed, canSave: true }),
  discard: { onKeep: () => undefined, onDiscard: () => undefined },
};
const capacityLoading = { capacity: limitsCapacity('loading') };
const capacityFailed = { capacity: limitsCapacity('error') };
const noLimits = { capacity: limitsCapacity('empty') };
const platformUnset = { capacity: { ...limitsCapacity('unset'), platformUnset: true } };
const usageUnknown = { capacity: limitsCapacity('unknown') };
const aboveMaximum = { capacity: limitsCapacity('over') };
const runner = { lead: <SetupWarningBanner warning={runnerSetupWarnings.failed} /> };
const readOnly = { onEdit: undefined };

export const Everyday: Story = wide();
export const EverydayPhone: Story = phone();
export const OrganizationAdmin: Story = wide(orgAdmin);
export const OrganizationAdminPhone: Story = phone(orgAdmin);
export const ProductDefaults: Story = wide();
export const ProductDefaultsPhone: Story = phone();
export const AllOff: Story = wide({ limits: limitsAllOff });
export const AllOffPhone: Story = phone({ limits: limitsAllOff });
export const KeepGoing: Story = wide(keepGoing);
export const KeepGoingPhone: Story = phone(keepGoing);
export const OddValues: Story = wide({ limits: limitsOddValues });
export const OddValuesPhone: Story = phone({ limits: limitsOddValues });
export const FromPausedRun: Story = wide(fromPaused);
export const FromPausedRunPhone: Story = phone(fromPaused);
export const FromTimedOutRun: Story = wide(fromTimedOut);
export const FromTimedOutRunPhone: Story = phone(fromTimedOut);
export const EditNewRuns: Story = wide(newRuns);
export const EditNewRunsPhone: Story = phone(newRuns);
export const EditLiveRuns: Story = wide(liveRuns);
export const EditLiveRunsPhone: Story = phone(liveRuns);
export const EditSavedSessions: Story = wide(savedSessions);
export const EditSavedSessionsPhone: Story = phone(savedSessions);
export const FieldErrors: Story = wide(fieldErrors);
export const FieldErrorsPhone: Story = phone(fieldErrors);
export const MoreFieldErrors: Story = wide(moreErrors);
export const MoreFieldErrorsPhone: Story = phone(moreErrors);
export const Saving: Story = wide(saving);
export const SavingPhone: Story = phone(saving);
export const Refused: Story = wide(refused);
export const RefusedPhone: Story = phone(refused);
export const SaveFailed: Story = wide(saveFailed);
export const SaveFailedPhone: Story = phone(saveFailed);
export const Leaving: Story = wide(leaving);
export const LeavingPhone: Story = phone(leaving);
export const CapacityLoading: Story = wide(capacityLoading);
export const CapacityLoadingPhone: Story = phone(capacityLoading);
export const CapacityFailed: Story = wide(capacityFailed);
export const CapacityFailedPhone: Story = phone(capacityFailed);
export const CapacityNoLimits: Story = wide(noLimits);
export const CapacityNoLimitsPhone: Story = phone(noLimits);
export const PlatformCapacityUnset: Story = wide(platformUnset);
export const PlatformCapacityUnsetPhone: Story = phone(platformUnset);
export const UsageUnknown: Story = wide(usageUnknown);
export const UsageUnknownPhone: Story = phone(usageUnknown);
export const AboveMaximum: Story = wide(aboveMaximum);
export const AboveMaximumPhone: Story = phone(aboveMaximum);
export const RunnerNeedsAttention: Story = wide(runner);
export const RunnerNeedsAttentionPhone: Story = phone(runner);
export const ReadOnly: Story = wide(readOnly);
export const ReadOnlyPhone: Story = phone(readOnly);

// No access, loading and load error are what the route already shows for every page.
const noAccess = () => (
  <main id="main">
    <EmptyState
      headingLevel={1}
      title="You don't have access"
      body="Ask an owner of this organization to give you access."
    />
  </main>
);
const pageLoading = () => (
  <main id="main">
    <RouteSkeleton />
  </main>
);
const pageError = () => (
  <main id="main">
    <RouteLoadError
      title="Could not load the limits. Try again."
      requestId="req_01JDE7Q3M9KT"
      onRetry={() => undefined}
    />
  </main>
);
export const NoAccess: Story = page(900, 1440, noAccess);
export const NoAccessPhone: Story = page(844, 390, noAccess);
export const PageLoading: Story = page(900, 1440, pageLoading);
export const PageLoadingPhone: Story = page(844, 390, pageLoading);
export const PageError: Story = page(900, 1440, pageError);
export const PageErrorPhone: Story = page(844, 390, pageError);
