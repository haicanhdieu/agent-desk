import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ApiError } from '@agentdesk/contracts/client';
import { createFileRoute } from '@tanstack/react-router';
import type { AllocationTableProps, AllocationValue } from '@/components';
import {
  budgetOf,
  changedIds,
  conflictOutcome,
  hasErrors,
  PLATFORM_ERROR_COPY,
  poolFigures,
  poolTotal,
  reviewChanges,
  rowBounds,
  stageRow,
  toOrgRow,
  validateAllocations,
  type ParentLimits,
} from '@/features/resources/map';
import { useSavePlatformAllocations } from '@/features/resources/mutations';
import { platformAllocationsQuery, platformPoolQuery } from '@/features/resources/queries';
import {
  PlatformCapacity,
  type PlatformCapacityProps,
  type PlatformCapacityReadyState,
} from '@/screens/PlatformCapacity';

// The platform admin's Capacity page: the pool and every org's limits in one table, saved together after a review. The
// review step and its checks run here from the data just read; the API checks again and is the authority. A 403 from a
// read shows the no-access state. UI only: nothing here grants access.
export const Route = createFileRoute('/platform/capacity')({
  staticData: { chrome: { mode: 'standard', scope: 'platform', item: 'platformCapacity' } },
  component: PlatformCapacityPage,
});

type AllocationErrors = AllocationTableProps['errors'][string];

const SAVED_DETAIL = 'Applies to new runs. Running runs keep their reservation.';
const BLOCKED = "These changes can't be saved. Close this window and fix the marked fields.";
const NOT_SAVED = { title: 'Could not save. Nothing was applied.', detail: 'Your entries are kept. Try again.' };

function PlatformCapacityPage() {
  const rowsQuery = useQuery(platformAllocationsQuery());
  const poolQuery = useQuery(platformPoolQuery());
  const save = useSavePlatformAllocations();
  const [staged, setStaged] = useState<Record<string, AllocationValue>>({});
  const [errors, setErrors] = useState<Record<string, AllocationErrors>>({});
  const [reviewing, setReviewing] = useState(false);
  const [stale, setStale] = useState(false);
  const [formError, setFormError] = useState<PlatformCapacityReadyState['formError']>();
  const [notice, setNotice] = useState<{ title: string; detail: string }>();

  const failed = [rowsQuery, poolQuery].find((q) => q.isError);
  const rowDtos = rowsQuery.data;
  const pool = poolQuery.data;

  let state: PlatformCapacityProps['state'];
  let review: PlatformCapacityProps['review'];
  let onChange: PlatformCapacityProps['onChange'] = () => undefined;
  let onReview: PlatformCapacityProps['onReview'] = () => undefined;
  let onConfirm: PlatformCapacityProps['onConfirm'] = () => undefined;

  const reload = () => {
    setStaged({});
    setErrors({});
    setStale(false);
    setFormError(undefined);
    setReviewing(false);
    void rowsQuery.refetch();
    void poolQuery.refetch();
  };

  if (failed?.error instanceof ApiError && failed.error.status === 403) {
    state = { kind: 'forbidden' };
  } else if (failed) {
    const requestId = failed.error instanceof ApiError ? failed.error.requestId : undefined;
    state = {
      kind: 'error',
      ...(requestId !== undefined && { requestId }),
      onRetry: () => {
        void rowsQuery.refetch();
        void poolQuery.refetch();
      },
    };
  } else if (rowDtos === undefined || pool === undefined) {
    state = { kind: 'loading' };
  } else {
    const rows = rowDtos.map(toOrgRow);
    const total = poolTotal(pool);
    const parent: ParentLimits | null = total && {
      cpu: { guaranteed: total.cpu, maximum: total.cpu },
      memory: { guaranteed: total.memory, maximum: total.memory },
    };
    const budget = budgetOf(rows, staged, total ?? { cpu: 0, memory: 0 });

    onChange = (orgId, limits) => {
      setStaged((prev) => stageRow(prev, rows, orgId, limits));
      setErrors((prev) => Object.fromEntries(Object.entries(prev).filter(([id]) => id !== orgId)));
      setFormError(undefined);
    };
    onReview = () => {
      setErrors(validateAllocations(rows, staged, parent, PLATFORM_ERROR_COPY));
      setFormError(undefined);
      setReviewing(true);
    };
    onConfirm = () => {
      const ids = changedIds(rows, staged);
      const body = ids.flatMap((orgId) => {
        const limits = staged[orgId];
        const dto = rowDtos.find((r) => r.orgId === orgId);
        return limits && dto ? [{ orgId, version: dto.version, limits }] : [];
      });
      if (hasErrors(errors) || body.length === 0) return;
      save.mutate(
        { rows: body },
        {
          onSuccess: () => {
            setStaged({});
            setErrors({});
            setReviewing(false);
            setStale(false);
            setNotice({ title: 'Capacity saved', detail: SAVED_DETAIL });
          },
          onError: (error) => {
            setReviewing(false);
            const outcome = error.status === 409 ? conflictOutcome(error, ids, PLATFORM_ERROR_COPY) : undefined;
            setStale(outcome?.stale ?? false);
            setErrors(outcome?.errors ?? {});
            if (!outcome || (!outcome.stale && !hasErrors(outcome.errors))) setFormError(NOT_SAVED);
          },
        },
      );
    };

    state = {
      kind: 'ready',
      summary:
        total === null
          ? { figures: null, state: 'unset', onRetry: reload }
          : { figures: poolFigures(pool), state: 'ready', onRetry: reload },
      rows,
      staged,
      errors,
      footer: rows.length === 0 ? null : budget,
      bounds: rowBounds(rows, staged, parent),
      readOnly: false,
      platformUnset: total === null,
      overAllocated: pool.overAllocated,
      saving: save.isPending,
      ...(stale && { stale: { onReload: reload } }),
      ...(formError && { formError }),
      ...(notice && { notice: { ...notice, onDismiss: () => setNotice(undefined) } }),
    };
    if (reviewing) {
      review = {
        changes: reviewChanges(rows, staged),
        budget: { ...budget, ...(hasErrors(errors) && { error: BLOCKED }) },
      };
    }
  }

  return (
    <PlatformCapacity
      state={state}
      {...(review && { review })}
      onChange={onChange}
      onReview={onReview}
      onDiscard={() => {
        setStaged({});
        setErrors({});
        setFormError(undefined);
      }}
      onConfirm={onConfirm}
      onCancelReview={() => setReviewing(false)}
    />
  );
}
