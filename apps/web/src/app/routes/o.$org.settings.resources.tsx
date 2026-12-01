import { useState } from 'react';
import { useQuery, useSuspenseQuery } from '@tanstack/react-query';
import { ApiError } from '@agentdesk/contracts/client';
import { can } from '@agentdesk/contracts';
import { createFileRoute } from '@tanstack/react-router';
import type { AllocationTableProps, AllocationValue } from '@/components';
import { requirePermission } from '@/features/access/guards';
import { orgAccessQuery, toAccess } from '@/features/access/queries';
import { orgsQuery } from '@/features/auth/session';
import {
  budgetOf,
  changedIds,
  conflictOutcome,
  hasErrors,
  hasNoLimits,
  isAtCapacity,
  isOverReserved,
  ORG_ERROR_COPY,
  stageRow,
  toProjectRow,
  validateAllocations,
} from '@/features/resources/map';
import { useSaveOrgAllocations } from '@/features/resources/mutations';
import { orgAllocationsQuery, orgResourcesQuery } from '@/features/resources/queries';
import { OrgResources, type OrgResourcesReadyState, type OrgResourcesState } from '@/screens/OrgResources';

// The org's Resources page: its own figures and its projects' limits, saved with no review step. The checks run here
// from the data just read; the API checks again and is the authority. It needs `resource-allocation:read` at org level
// (a project grant never gives it) and keeps its own no-access state. UI only: nothing here grants access.
export const Route = createFileRoute('/o/$org/settings/resources')({
  staticData: { chrome: { mode: 'standard', scope: 'org', item: 'resources', crumb: 'Resources' } },
  beforeLoad: ({ context: { queryClient }, params }) =>
    requirePermission(queryClient, params.org, 'resource-allocation:read'),
  component: ResourcesPage,
});

type AllocationErrors = AllocationTableProps['errors'][string];

const SAVED_DETAIL = 'Applies to new runs. Running runs keep their reservation.';
const NOT_SAVED = { title: 'Could not save. Nothing was applied.', detail: 'Your entries are kept. Try again.' };

function ResourcesPage() {
  const { org } = Route.useParams();
  const { data: orgs } = useSuspenseQuery(orgsQuery);
  const orgId = orgs.find((o) => o.slug === org)?.id;
  // Keyed on the org: nothing of the previous org's page survives a switch.
  return <ResourcesContent key={org} org={org} orgId={orgId} />;
}

function ResourcesContent({ org, orgId }: { org: string; orgId: string | undefined }) {
  const { data: accessDto } = useSuspenseQuery(orgAccessQuery(org));
  const access = toAccess(accessDto);
  const allowed = can(access, 'resource-allocation:read');
  const enabled = allowed && orgId !== undefined;
  // Nothing is requested without the read permission (the page is the no-access state).
  const figuresQuery = useQuery({ ...orgResourcesQuery(org, orgId ?? ''), enabled });
  const rowsQuery = useQuery({ ...orgAllocationsQuery(org, orgId ?? ''), enabled });
  const save = useSaveOrgAllocations(org, orgId ?? '');
  const [staged, setStaged] = useState<Record<string, AllocationValue>>({});
  const [errors, setErrors] = useState<Record<string, AllocationErrors>>({});
  const [stale, setStale] = useState(false);
  const [formError, setFormError] = useState<OrgResourcesReadyState['formError']>();
  const [notice, setNotice] = useState<{ title: string; detail: string }>();

  const failed = [figuresQuery, rowsQuery].find((q) => q.isError);
  const figures = figuresQuery.data;
  const rowDtos = rowsQuery.data;

  const reload = () => {
    setStaged({});
    setErrors({});
    setStale(false);
    setFormError(undefined);
    void figuresQuery.refetch();
    void rowsQuery.refetch();
  };

  let state: OrgResourcesState;
  let onChange: (projectId: string, limits: AllocationValue) => void = () => undefined;
  let onSave: () => void = () => undefined;

  if (!allowed || (failed?.error instanceof ApiError && failed.error.status === 403)) {
    state = { kind: 'forbidden' };
  } else if (failed) {
    const requestId = failed.error instanceof ApiError ? failed.error.requestId : undefined;
    state = {
      kind: 'error',
      ...(requestId !== undefined && { requestId }),
      onRetry: () => {
        void figuresQuery.refetch();
        void rowsQuery.refetch();
      },
    };
  } else if (figures === undefined || rowDtos === undefined) {
    state = { kind: 'loading' };
  } else {
    const rows = rowDtos.map(toProjectRow);
    const noLimits = hasNoLimits(figures);

    onChange = (projectId, limits) => {
      setStaged((prev) => stageRow(prev, rows, projectId, limits));
      setErrors((prev) => Object.fromEntries(Object.entries(prev).filter(([id]) => id !== projectId)));
      setFormError(undefined);
    };
    onSave = () => {
      const found = validateAllocations(rows, staged, figures, ORG_ERROR_COPY);
      setErrors(found);
      setFormError(undefined);
      setNotice(undefined);
      if (hasErrors(found)) return;
      const ids = changedIds(rows, staged);
      const body = ids.flatMap((projectId) => {
        const limits = staged[projectId];
        return limits ? [{ projectId, limits }] : [];
      });
      if (body.length === 0) return;
      save.mutate(
        { rows: body },
        {
          onSuccess: () => {
            setStaged({});
            setErrors({});
            setStale(false);
            setNotice({ title: 'Project limits saved', detail: SAVED_DETAIL });
          },
          onError: (error) => {
            const outcome = error.status === 409 ? conflictOutcome(error, ids, ORG_ERROR_COPY) : undefined;
            setStale(outcome?.stale ?? false);
            setErrors(outcome?.errors ?? {});
            if (!outcome || (!outcome.stale && !hasErrors(outcome.errors))) setFormError(NOT_SAVED);
          },
        },
      );
    };

    state = {
      kind: 'ready',
      summary: noLimits
        ? { figures: null, state: 'empty', onRetry: reload }
        : { figures, state: 'ready', onRetry: reload },
      rows,
      staged,
      errors,
      footer:
        rows.length === 0
          ? null
          : budgetOf(rows, staged, { cpu: figures.cpu.guaranteed, memory: figures.memory.guaranteed }),
      readOnly: !can(access, 'resource-allocation:update'),
      // The org's figures do not say whether the operator set the platform total, so this page cannot tell.
      platformUnset: false,
      noLimits,
      atCapacity: isAtCapacity(figures),
      overReserved: isOverReserved(figures),
      saving: save.isPending,
      ...(stale && { stale: { onReload: reload } }),
      ...(formError && { formError }),
      ...(notice && { notice: { ...notice, onDismiss: () => setNotice(undefined) } }),
    };
  }

  return (
    <OrgResources
      state={state}
      onChange={onChange}
      onSave={onSave}
      onDiscard={() => {
        setStaged({});
        setErrors({});
        setFormError(undefined);
      }}
    />
  );
}
