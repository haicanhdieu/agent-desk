import type { Meta, StoryObj } from '@storybook/react-vite';
import { userEvent, within } from 'storybook/test';
import { ChangeRoleDialog, type ChangeRoleDialogProps, type PaginationProps } from '../components';
import {
  accessProjectRoleIds,
  accessProjects,
  auditRows,
  memberRows,
  orgPluginRows,
  orgSettingsFixtures,
  pagedAuditLastPage,
  platformEditAuditRows,
  platformSuspendAuditRows,
  projectRoleCards,
  roleCards,
} from '../mocks';
import { resourceAuditRows } from '@/mocks/audit';
import type { MemberRowView, ProjectGrantView } from '../mocks/types';
import { OrgAudit as OrgAuditScreen, type OrgAuditProps } from '@/screens/OrgAudit';
import { OrgGeneral as OrgGeneralScreen, type OrgGeneralProps, type RunnerSecretsSection } from './OrgGeneral';
import { OrgMembers as OrgMembersScreen, type OrgMembersProps } from '@/screens/OrgMembers';
import { OrgSettingsFrame, OrgShellFrame } from '@/screens/orgShellFrame';
import { OrgPlugins as OrgPluginsScreen, type OrgPluginsProps } from '@/screens/OrgPlugins';
import { viewport } from '@/screens/viewports';

const noop = () => undefined;

const meta = {
  title: 'Next/credential-broker/Screens/OrgSettings',
  parameters: { layout: 'fullscreen' },
  globals: viewport(1440, 900),
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

const members = (
  state: OrgMembersProps['state'],
  extra: Partial<OrgMembersProps> = {},
  frame: Pick<Parameters<typeof OrgSettingsFrame>[0], 'role' | 'sideMenu'> = { role: 'owner' },
) => (
  <OrgSettingsFrame {...frame} active="members">
    <OrgMembersScreen state={state} onChangeRole={noop} onRemove={noop} {...extra} />
  </OrgSettingsFrame>
);
const ready = (
  rows: OrgMembersProps['state'] extends infer S ? (S extends { kind: 'ready'; rows: infer R } ? R : never) : never,
  busyUserId: string | null = null,
  pagination?: Extract<OrgMembersProps['state'], { kind: 'ready' }>['pagination'],
): OrgMembersProps['state'] => ({ kind: 'ready', rows, busyUserId, ...(pagination && { pagination }) });

const ownerRows = memberRows.owner;
const caller = ownerRows.find((r) => r.you);
const other = ownerRows.find((r) => r.handle === 'cleo');
if (!caller || !other) throw new Error('member fixtures lost the caller or Cleo');

export const OrgMembers: Story = {
  name: 'Members, owner: several owners, No role, grants by scope',
  render: () => members(ready(ownerRows)),
};
export const OrgMembersManyGrants: Story = {
  name: 'Members, many grants: the chips wrap, none is cut off',
  render: () => members(ready(memberRows.manyGrants)),
};
export const OrgMembersAdmin: Story = {
  name: 'Members, org admin: owner rows have no actions',
  render: () => members(ready(memberRows.admin), {}, { role: 'admin' }),
};
export const OrgMembersPaged: Story = {
  name: 'Members, page 2 of 2',
  render: () =>
    members(
      ready(memberRows.paged.slice(20), null, {
        page: 2,
        pageSize: 20,
        total: 25,
        onPageChange: noop,
        onPageSizeChange: noop,
      }),
    ),
};
export const OrgMembersEmpty: Story = {
  name: 'Members, empty (only via a clamped page)',
  render: () => members(ready([])),
};
export const OrgMembersLoading: Story = {
  name: 'Members, loading',
  render: () => members({ kind: 'loading' }),
};
export const OrgMembersError: Story = {
  name: 'Members, failed to load',
  render: () => members({ kind: 'error', requestId: 'req_01JD7Q3M8V2K', onRetry: noop }),
};
export const OrgMembersForbidden: Story = {
  name: 'Members, no access (member or viewer): no side menu',
  render: () => members({ kind: 'forbidden' }, {}, { role: 'member', sideMenu: false }),
};
export const OrgMembersRowMenu: Story = {
  name: 'Members, row menu on another member',
  render: () => members(ready(ownerRows), { openMenuUserId: other.userId }),
};
export const OrgMembersRowMenuSelf: Story = {
  name: "Members, the caller's own row has no menu (nobody changes or removes themselves)",
  render: () => members(ready(ownerRows)),
};
export const OrgMembersBusy: Story = {
  name: 'Members, request in flight: row menu disabled',
  render: () => members(ready(ownerRows, other.userId)),
};

const orgName = orgSettingsFixtures.org.name;
const find = (rows: MemberRowView[], handle: string): MemberRowView => {
  const m = rows.find((r) => r.handle === handle);
  if (!m) throw new Error(`member fixtures lost ${handle}`);
  return m;
};
const cardId = (key: string) => roleCards.ownerCaller.find((c) => c.key === key)?.roleId ?? null;

/** The project grants of `target` as the dialog edits them (the row's project chips, with the ids the fixtures use). */
const projectGrantsOf = (target: MemberRowView): ProjectGrantView[] =>
  target.grants.flatMap((g, i): ProjectGrantView[] => {
    const project = accessProjects.find((p) => p.label === g.scopeName);
    const roleId = accessProjectRoleIds[g.roleName.toLowerCase() as keyof typeof accessProjectRoleIds];
    return project && roleId
      ? [
          {
            assignmentId: `d1000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
            projectId: project.id,
            projectName: g.scopeName,
            roleId,
            roleName: g.roleName,
          },
        ]
      : [];
  });

/** The change-access dialog over the list, for the member `target`. */
const changeRole = (
  target: MemberRowView,
  over: Partial<ChangeRoleDialogProps> = {},
  rows: MemberRowView[] = ownerRows,
  frame: Pick<Parameters<typeof OrgSettingsFrame>[0], 'role' | 'sideMenu'> = { role: 'owner' },
) =>
  members(
    ready(rows),
    {
      children: (
        <ChangeRoleDialog
          memberName={target.name}
          orgName={orgName}
          options={roleCards.ownerCaller}
          current={target.role ? cardId(target.role.key) : null}
          self={target.you}
          currentIsOwner={target.role?.key === 'owner'}
          projectAccess={{
            grants: projectGrantsOf(target),
            projects: accessProjects,
            roles: projectRoleCards,
            canEdit: true,
          }}
          saving={false}
          onSave={noop}
          onCancel={noop}
          {...over}
        />
      ),
    },
    frame,
  );
const pick =
  (name: string): Story['play'] =>
  async ({ canvasElement }) => {
    await userEvent.click(await within(canvasElement.ownerDocument.body).findByRole('radio', { name }));
  };

const cleo = other;
const ben = find(ownerRows, 'ben');
const dana = find(ownerRows, 'dana');
const eli = find(ownerRows, 'eli');
const priya = find(ownerRows, 'priya');

export const OrgMembersChangeRole: Story = {
  name: 'Change access, owner caller: Owner card offered, current role preselected, project grants',
  render: () => changeRole(cleo),
};
export const OrgMembersChangeRoleAdmin: Story = {
  name: 'Change access, org admin caller: no Owner card',
  render: () =>
    changeRole(find(memberRows.admin, 'dana'), { options: roleCards.adminCaller }, memberRows.admin, { role: 'admin' }),
};
const fatima = find(memberRows.manyGrants, 'fatima');
export const OrgMembersChangeAccessMany: Story = {
  name: 'Change access, long list: many project grants',
  render: () => changeRole(fatima, {}, memberRows.manyGrants),
};
export const OrgMembersChangeAccessEmpty: Story = {
  name: 'Change access, empty project section: no project access yet',
  render: () => changeRole(find(ownerRows, 'dana')),
};
export const OrgMembersMakeOwner: Story = {
  name: 'Change access, owner picks Owner: inline note',
  render: () => changeRole(ben),
  play: pick('Owner'),
};
export const OrgMembersStepDown: Story = {
  name: 'Change access, owner on own row picks Admin: step-down warning',
  render: () => changeRole(caller),
  play: pick('Admin'),
};
export const OrgMembersChangeRoleSaving: Story = {
  name: 'Change access, saving',
  render: () => changeRole(eli, { saving: true }),
};
export const OrgMembersChangeRoleError: Story = {
  name: 'Change access, refused (403): Banner in the dialog',
  render: () => changeRole(dana, { error: { kind: 'forbidden', requestId: 'req_01JD7Q3M8V2K' } }),
};
const soleOwnerRows = ownerRows.map((r) =>
  r.userId === priya.userId ? { ...r, role: { key: 'admin' as const, name: 'Admin' } } : r,
);
export const OrgMembersLastOwner: Story = {
  name: 'Change access, sole owner steps down: 409, dialog stays open',
  render: () => changeRole(caller, { error: { kind: 'lastOwner' } }, soleOwnerRows),
  play: pick('Member'),
};
export const OrgMembersRoleChanged: Story = {
  name: 'Members, role changed: list refetched, toast',
  render: () =>
    members(
      ready(
        ownerRows.map((r) => (r.userId === cleo.userId ? { ...r, role: { key: 'admin' as const, name: 'Admin' } } : r)),
      ),
      { notice: { tone: 'ok', title: 'Role changed', onDismiss: noop } },
    ),
};
export const OrgMembersGone: Story = {
  name: 'Members, member removed meanwhile: dialog closed, list refetched, error toast',
  render: () =>
    members(ready(ownerRows.filter((r) => r.userId !== dana.userId)), {
      notice: { tone: 'error', title: 'Member is no longer in the organization', onDismiss: noop },
    }),
};
const removeConfirm = (over: Partial<NonNullable<OrgMembersProps['removeConfirm']>> = {}) => ({
  memberName: cleo.name,
  orgName,
  onConfirm: noop,
  onCancel: noop,
  ...over,
});
export const OrgMembersRemoveConfirm: Story = {
  name: 'Members, remove confirmation',
  render: () => members(ready(ownerRows), { removeConfirm: removeConfirm() }),
};
export const OrgMembersRemoving: Story = {
  name: 'Members, removing',
  render: () => members(ready(ownerRows, cleo.userId), { removeConfirm: removeConfirm({ busy: true }) }),
};
export const OrgMembersRemoved: Story = {
  name: 'Members, removed: list refetched, toast',
  render: () =>
    members(ready(ownerRows.filter((r) => r.userId !== cleo.userId)), {
      notice: { tone: 'ok', title: `${cleo.name} removed`, onDismiss: noop },
    }),
};
export const OrgMembersRemoveLastOwner: Story = {
  name: 'Members, remove refused (409 last owner): toast, list refetched',
  render: () =>
    members(ready(soleOwnerRows), {
      notice: { tone: 'error', title: 'The organization needs at least one owner', onDismiss: noop },
    }),
};

// Runner secrets (credential broker): the org owner edits the exposed-secrets setting; an org admin reads it.
const ownerSecrets = (
  over: Partial<Extract<RunnerSecretsSection, { kind: 'edit' }>> = {},
): RunnerSecretsSection => ({
  kind: 'edit',
  policy: 'allowed',
  saved: 'allowed',
  saving: false,
  onChange: noop,
  onSave: noop,
  ...over,
});
const general = (
  over: Partial<OrgGeneralProps> = {},
  frame: Pick<Parameters<typeof OrgSettingsFrame>[0], 'role' | 'sideMenu' | 'orgName'> = { role: 'owner' },
) => (
  <OrgSettingsFrame {...frame} active="general">
    <OrgGeneralScreen
      state={{ kind: 'ready' }}
      name={{ value: orgSettingsFixtures.org.name, onChange: noop }}
      slug={{ value: orgSettingsFixtures.org.slug, onChange: noop }}
      dirty={false}
      saving={false}
      onSave={noop}
      runnerSecrets={ownerSecrets()}
      {...over}
    />
  </OrgSettingsFrame>
);
const renamed = `${orgSettingsFixtures.org.name} Group`;
const longName =
  'Harbor Labs Platform Engineering, Developer Experience and Internal Tooling Group for North America and Europe';
const slugFormat = 'Use lowercase letters, numbers and dashes, with no dash at the start or end.';

export const OrgGeneral: Story = {
  name: 'General, ready: nothing changed, Save disabled',
  render: () => general(),
};
export const OrgGeneralSaving: Story = {
  name: 'General, saving a new name',
  render: () => general({ name: { value: renamed, onChange: noop }, dirty: true, saving: true }),
};
export const OrgGeneralSaved: Story = {
  name: 'General, saved: switcher shows the new name, toast',
  render: () =>
    general(
      {
        name: { value: renamed, onChange: noop },
        notice: { tone: 'ok', title: 'Organization updated', onDismiss: noop },
      },
      { role: 'owner', orgName: renamed },
    ),
};
export const OrgGeneralFieldErrors: Story = {
  name: 'General, field errors: empty name, bad URL format',
  render: () =>
    general({
      name: { value: '', error: 'Enter a name.', onChange: noop },
      slug: { value: '-harbor-', error: slugFormat, onChange: noop },
      dirty: true,
    }),
};
export const OrgGeneralNameTooLong: Story = {
  name: 'General, field error: name over 100 characters',
  render: () =>
    general({
      name: { value: longName, error: 'Use 100 characters or fewer.', onChange: noop },
      dirty: true,
    }),
};
export const OrgGeneralSlugTaken: Story = {
  name: 'General, field error: URL taken by another org, input kept',
  render: () =>
    general({
      slug: { value: 'northwind', error: 'This URL is taken. Try another.', onChange: noop },
      dirty: true,
    }),
};
export const OrgGeneralSlugConfirm: Story = {
  name: 'General, URL change confirmation',
  render: () =>
    general({
      slug: { value: 'harbor', onChange: noop },
      dirty: true,
      slugConfirm: { from: orgSettingsFixtures.org.slug, to: 'harbor', onConfirm: noop, onCancel: noop },
    }),
};
export const OrgGeneralFormError: Story = {
  name: 'General, form error with request ID, input kept',
  render: () =>
    general({
      name: { value: renamed, onChange: noop },
      dirty: true,
      formError: { title: 'Internal server error', requestId: 'req_01JD7Q3M8V2K' },
    }),
};
export const OrgGeneralRunnerSecrets: Story = {
  name: 'General, runner secrets: an owner picks Owner only',
  render: () => general({ runnerSecrets: ownerSecrets({ policy: 'owner_only' }) }),
};
export const OrgGeneralRunnerSecretsForbiddenPicked: Story = {
  name: 'General, runner secrets: Forbidden picked, with its help',
  render: () => general({ runnerSecrets: ownerSecrets({ policy: 'forbidden' }) }),
};
export const OrgGeneralRunnerSecretsSaving: Story = {
  name: 'General, runner secrets: saving',
  render: () => general({ runnerSecrets: ownerSecrets({ policy: 'forbidden', saving: true }) }),
};
export const OrgGeneralRunnerSecretsSaved: Story = {
  name: 'General, runner secrets: saved, toast',
  render: () =>
    general({
      runnerSecrets: ownerSecrets({ policy: 'forbidden', saved: 'forbidden' }),
      notice: { tone: 'ok', title: 'Saved', onDismiss: noop },
    }),
};
export const OrgGeneralRunnerSecretsError: Story = {
  name: 'General, runner secrets: save failed, choice kept',
  render: () =>
    general({
      runnerSecrets: ownerSecrets({
        policy: 'forbidden',
        formError: { title: 'Internal server error', requestId: 'req_01JE2B7K4Q9D' },
      }),
    }),
};
export const OrgGeneralRunnerSecretsFieldError: Story = {
  name: 'General, runner secrets: field error from the problem pointer',
  render: () =>
    general({
      runnerSecrets: ownerSecrets({
        policy: 'owner_only',
        fieldError: 'Pick Allowed, Owner only or Forbidden.',
      }),
    }),
};
export const OrgGeneralRunnerSecretsReadOnly: Story = {
  name: 'General, runner secrets: an org admin reads it',
  render: () => general({ runnerSecrets: { kind: 'read', policy: 'owner_only' } }, { role: 'admin' }),
};
export const OrgGeneralRunnerSecretsLoading: Story = {
  name: 'General, runner secrets: loading',
  render: () => general({ runnerSecrets: { kind: 'loading' } }),
};
export const OrgGeneralRunnerSecretsLoadError: Story = {
  name: 'General, runner secrets: could not load, Retry',
  render: () =>
    general({
      runnerSecrets: {
        kind: 'error',
        message: 'Could not load this setting.',
        requestId: 'req_01JE2B9P1M3R',
        onRetry: noop,
      },
    }),
};
export const OrgGeneralRunnerSecretsHidden: Story = {
  name: 'General, runner secrets: hidden without secret-policy:read',
  render: () => general({ runnerSecrets: undefined }, { role: 'admin' }),
};
export const OrgGeneralForbidden: Story = {
  name: 'General URL opened by a project admin: no access inside the layout',
  render: () => general({ state: { kind: 'forbidden' } }, { role: 'projectAdmin' }),
};

const audit = (
  state: OrgAuditProps['state'],
  frame: Pick<Parameters<typeof OrgSettingsFrame>[0], 'role' | 'sideMenu'> = { role: 'owner' },
) => (
  <OrgSettingsFrame {...frame} active="audit">
    <OrgAuditScreen state={state} />
  </OrgSettingsFrame>
);

export const OrgAudit: Story = {
  name: 'Audit log, newest first: role, owner, URL, name, removal, invitation, generic, platform admin, deleted user',
  render: () => audit({ kind: 'ready', rows: auditRows }),
};
export const OrgAuditPaged: Story = {
  name: 'Audit log, page 2 of 2',
  render: () =>
    audit({
      kind: 'ready',
      rows: pagedAuditLastPage,
      pagination: { page: 2, pageSize: 20, total: 25, onPageChange: noop, onPageSizeChange: noop },
    }),
};
export const OrgAuditEmpty: Story = {
  name: 'Audit log, empty',
  render: () => audit({ kind: 'ready', rows: [] }),
};
export const OrgAuditLoading: Story = {
  name: 'Audit log, loading',
  render: () => audit({ kind: 'loading' }),
};
export const OrgAuditError: Story = {
  name: 'Audit log, failed to load',
  render: () => audit({ kind: 'error', requestId: 'req_01JD7Q3M8V2K', onRetry: noop }),
};
export const OrgAuditForbidden: Story = {
  name: 'Audit log URL opened by a project admin: no access inside the layout',
  render: () => audit({ kind: 'forbidden' }, { role: 'projectAdmin' }),
};

export const OrgAuditPlatformSuspend: Story = {
  name: 'Audit log after reactivation: a platform admin suspended and reactivated the organization, no reason',
  render: () => audit({ kind: 'ready', rows: platformSuspendAuditRows }),
};

/** The allocation events worded as sentences: resource limits updated for two projects, a runner size changed. */
export const OrgAuditResourceLimits: Story = {
  name: 'Audit log, resource limits updated and runner size changed',
  render: () => audit({ kind: 'ready', rows: resourceAuditRows }),
};

export const OrgAuditPlatformEdit: Story = {
  name: 'Audit log after a platform edit: name and URL changes marked Platform admin, old and new values',
  render: () => audit({ kind: 'ready', rows: platformEditAuditRows }),
};

const titleOf = (r: (typeof auditRows)[number]): string => (r.what.kind === 'sentence' ? r.what.title : r.what.key);
const auditRowWith = (...parts: string[]) => {
  const row = auditRows.find((r) => parts.every((x) => titleOf(r).includes(x)));
  if (!row) throw new Error(`no audit row with ${parts.join(' ')}`);
  return row;
};

export const OrgAuditInvitationProjects: Story = {
  name: 'Audit log, invitation entries: 2 projects, more than 3 projects, org scope (no projects), expired',
  render: () =>
    audit({
      kind: 'ready',
      rows: [
        auditRowWith('eli@contractor.io', ' to invoicer-api, invoicer-web'),
        auditRowWith('wide.access@contractor.io', 'billing-jobs'),
        auditRowWith('long-invitee-'),
        auditRowWith('sam.reyes@contractor.io', 'expired'),
      ],
    }),
};
export const OrgAuditInvitationNoEmail: Story = {
  name: 'Audit log, an expired invitation entry without the email',
  render: () => audit({ kind: 'ready', rows: [...auditRows.slice(0, 5), auditRowWith('An invitation expired')] }),
};

// The org Settings pages in the one shell: the "Organization menu" with Members, Invitations, Audit log and General.
const shellStory = (story: Story): Story => ({ ...story, parameters: { ...story.parameters, shell: true } });
const membersCrumbs = [{ label: 'Members' }];
const membersInShell = (state: OrgMembersProps['state'], frame: Partial<Parameters<typeof OrgShellFrame>[0]> = {}) => (
  <OrgShellFrame viewer="owner" page="members" crumbs={membersCrumbs} {...frame}>
    <OrgMembersScreen state={state} onChangeRole={noop} onRemove={noop} />
  </OrgShellFrame>
);

export const OrgMembersSideMenu: Story = shellStory({
  name: 'Organization members, side menu (owner)',
  render: () => membersInShell(ready(ownerRows)),
});
export const OrgMembersSideMenuCollapsed: Story = shellStory({
  name: 'Organization members, menu collapsed',
  render: () => membersInShell(ready(ownerRows), { collapsed: true }),
});
export const OrgMembersSideMenuError: Story = shellStory({
  name: 'Organization members, menu could not load',
  render: () => membersInShell(ready(ownerRows), { viewer: 'error' }),
});
export const OrgMembersSideMenuLoading: Story = shellStory({
  name: 'Organization members, menu loading',
  render: () => membersInShell(ready(ownerRows), { viewer: 'loading' }),
});
export const OrgAuditForbiddenSideMenu: Story = shellStory({
  name: 'No access, organization menu',
  render: () => (
    <OrgShellFrame viewer="projectAdmin" page={null}>
      <OrgAuditScreen state={{ kind: 'forbidden' }} />
    </OrgShellFrame>
  ),
});

// BR-65: org General at 390x844 (phone board): one column, every control usable. The real shell frame draws the bar and the menu.
export const OrgGeneralPhone: Story = {
  name: 'Phone: organization general, one column',
  decorators: [
    (S) => (
      <div style={{ width: 390, height: 844 }}>
        <OrgShellFrame viewer="owner" page="general" height={844} crumbs={[{ label: 'General' }]}>
          <S />
        </OrgShellFrame>
      </div>
    ),
  ],
  globals: viewport(390, 844),
  render: () => (
    <OrgGeneralScreen
      state={{ kind: 'ready' }}
      name={{ value: orgSettingsFixtures.org.name, onChange: noop }}
      slug={{ value: orgSettingsFixtures.org.slug, onChange: noop }}
      dirty={false}
      saving={false}
      onSave={noop}
      runnerSecrets={ownerSecrets()}
    />
  ),
};

// BR-65: org Members and Audit log at 390x844 (phone boards): each row is a card with its value labels, the row menu and
// the pager are kept. The real shell frame draws the bar and the menu.
const orgListPhone = (page: 'members' | 'audit', crumb: string): NonNullable<Story['decorators']> => [
  (S) => (
    <div style={{ width: 390, height: 844 }}>
      <OrgShellFrame viewer="owner" page={page} height={844} crumbs={[{ label: crumb }]}>
        <S />
      </OrgShellFrame>
    </div>
  ),
];
const phonePagination: PaginationProps = {
  page: 1,
  pageSize: 20,
  total: 25,
  onPageChange: noop,
  onPageSizeChange: noop,
};

export const OrgMembersPhone: Story = {
  name: 'Phone: members as cards with labels',
  decorators: orgListPhone('members', 'Members'),
  globals: viewport(390, 844),
  render: () => (
    <OrgMembersScreen
      state={ready(memberRows.paged.slice(0, 5), null, phonePagination)}
      onChangeRole={noop}
      onRemove={noop}
    />
  ),
};

export const OrgAuditPhone: Story = {
  name: 'Phone: audit log as cards with labels',
  decorators: orgListPhone('audit', 'Audit log'),
  globals: viewport(390, 844),
  render: () => <OrgAuditScreen state={{ kind: 'ready', rows: auditRows, pagination: phonePagination }} />,
};

// Plugins (new).
const pluginsFrame = (
  over: Partial<OrgPluginsProps> = {},
  frame: Pick<Parameters<typeof OrgSettingsFrame>[0], 'role' | 'sideMenu'> = { role: 'owner' },
) => (
  <OrgSettingsFrame {...frame} active="plugins">
    <OrgPluginsScreen view={{ kind: 'ready', rows: orgPluginRows }} onToggle={noop} {...over} />
  </OrgSettingsFrame>
);
const orgFirstPlugin = orgPluginRows[0];
if (!orgFirstPlugin) throw new Error('plugin fixtures lost their first row');

export const OrgPlugins: Story = {
  name: 'Plugins, owner: platform-enabled only, some set and some default',
  render: () => pluginsFrame(),
};
export const OrgPluginsLoading: Story = {
  name: 'Plugins, loading',
  render: () => pluginsFrame({ view: { kind: 'loading' } }),
};
export const OrgPluginsEmpty: Story = {
  name: 'Plugins, none enabled by the platform',
  render: () => pluginsFrame({ view: { kind: 'ready', rows: [] } }),
};
export const OrgPluginsError: Story = {
  name: 'Plugins, failed to load',
  render: () =>
    pluginsFrame({
      view: { kind: 'error', title: 'Internal server error', requestId: 'req_01JDR2F2P6YC', onRetry: noop },
    }),
};
export const OrgPluginsReadOnly: Story = {
  name: 'Plugins, can read but not update: switches disabled',
  render: () => pluginsFrame({ readOnly: true }),
};
export const OrgPluginsForbidden: Story = {
  name: 'Plugins, no access (member or viewer): no side menu',
  render: () => pluginsFrame({ view: { kind: 'forbidden' } }, { role: 'member', sideMenu: false }),
};
export const OrgPluginsDisableConfirm: Story = {
  name: 'Plugins, disable confirm',
  render: () => pluginsFrame({ disableConfirm: { row: orgFirstPlugin, busy: false, onConfirm: noop, onCancel: noop } }),
};
