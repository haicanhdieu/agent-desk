import type { Meta, StoryObj } from '@storybook/react-vite';
import { auditRows, platformAuditRows, projectAuditRowsExpired, runnerAuditRows } from '../mocks';
import type { AuditRowView } from '@/mocks/types';
import { AuditRow, auditColumns } from '@/components/AuditRow';
import { DataTable } from '@/components/DataTable';

const meta = {
  title: 'Next/network-phase-profiles/Components/AuditRow',
  component: AuditRow,
  parameters: { layout: 'padded' },
  decorators: [
    (S) => (
      <DataTable columns={auditColumns}>
        <S />
      </DataTable>
    ),
  ],
} satisfies Meta<typeof AuditRow>;
export default meta;
type Story = StoryObj<typeof meta>;

const at = (i: number): AuditRowView => {
  const r = auditRows[i];
  if (!r) throw new Error(`no audit row ${i}`);
  return r;
};

const expiredNoEmail = projectAuditRowsExpired.find((r) => r.what.kind === 'sentence' && !r.what.title.includes('@'));
if (!expiredNoEmail) throw new Error('no expired invitation row without an email');

const withNote = platformAuditRows.find((r) => r.note);
if (!withNote) throw new Error('no platform audit row with a note');

export const RoleChanged: Story = { args: { row: at(0) } };
export const MadeOwner: Story = { args: { row: at(1) } };
export const SlugChanged: Story = { args: { row: at(2) } };
export const OrgRenamed: Story = { args: { row: at(3) } };
export const MemberRemoved: Story = { args: { row: at(4) } };
export const InvitationCreated: Story = { args: { row: at(5) } };
export const GenericRequest: Story = { args: { row: at(6) } };
export const PlatformAdminActor: Story = { args: { row: at(7) } };
export const DeletedActor: Story = { args: { row: at(8) } };
export const LongText: Story = { args: { row: at(9) } };

export const InvitationWithProjects: Story = { args: { row: at(11) } };
export const InvitationManyProjects: Story = { args: { row: at(10) } };
export const InvitationOrgScope: Story = { args: { row: at(9) } };
export const InvitationExpired: Story = { args: { row: at(12) } };
export const InvitationExpiredNoEmail: Story = { args: { row: expiredNoEmail } };
export const WithNote: Story = { args: { row: withNote } };

const updatedProject: AuditRowView = {
  ...at(0),
  id: 'story-changes',
  what: {
    kind: 'sentence',
    parts: [
      { text: 'Alice Doe', strong: true },
      { text: ' updated the settings of ', strong: false },
      { text: 'Harbor API', strong: true },
    ],
    title: 'Alice Doe updated the settings of Harbor API',
  },
  changes: [
    { label: 'Name', from: 'API', to: 'Harbor API' },
    { label: 'Run time limit (seconds)', from: '3600', to: '7200' },
    { label: 'Max turns', from: '5', to: null },
  ],
};
/** Collapsed: a "Show changes" toggle under the sentence; press it for the Field / Old value / New value table. */
export const WithChanges: Story = { args: { row: updatedProject } };
export const WithLongChangedValues: Story = {
  args: {
    row: {
      ...updatedProject,
      id: 'story-changes-long',
      changes: [{ label: 'Command', from: 'fix '.repeat(60).trim(), to: 'implement '.repeat(60).trim() }],
    },
  },
};

// Runner rows: the runner's name in bold after "on runner"; a deleted runner reads with the name stored with the row.
export const RunnerEnvChanged: Story = { args: { row: runnerAuditRows.envChanged } };
export const RunnerSecretChanged: Story = { args: { row: runnerAuditRows.secretChanged } };
export const RunnerScriptUpdated: Story = { args: { row: runnerAuditRows.scriptUpdated } };
export const RunnerSetupTestStarted: Story = { args: { row: runnerAuditRows.setupTestStarted } };
export const RunnerSizeChanged: Story = { args: { row: runnerAuditRows.sizeChanged } };
export const RunnerDeleted: Story = { args: { row: runnerAuditRows.deleted } };
export const RunnerCreated: Story = { args: { row: runnerAuditRows.created } };
export const RunnerMadeDefault: Story = { args: { row: runnerAuditRows.madeDefault } };
export const RunnerNetworkChanged: Story = { args: { row: runnerAuditRows.networkChanged } };
// Saved before profiles: the entry names none.
export const RunnerNetworkChangedBeforeProfiles: Story = {
  args: { row: runnerAuditRows.networkChangedBeforeProfiles },
};
