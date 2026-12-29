import type {
  CreateAssignmentRequest,
  CreateInvitationRequest,
  GrantPlatformAdminRequest,
  OrgStatus,
  Page,
  PlatformAdminDto,
  PlatformAssignmentDto,
  PlatformInvitationDto,
  PlatformOrgDetailDto,
  PromptPreviewResponse,
  PromptPurpose,
  PromptTemplateDto,
  UpdateOrgRequest,
} from '@agentdesk/contracts';
import { ApiError } from '@agentdesk/contracts/client';
import { useMutation, useQueryClient, type QueryClient, type UseMutationResult } from '@tanstack/react-query';
import { accessKeys } from '../access/keys';
import { api } from '../api';
import { orgsQuery } from '../auth/session';
import { platformKeys } from './keys';

/** Every platform change writes a platform audit entry: the cached audit pages (fresh for 30 s) read again. */
export const refreshAudit = (queryClient: QueryClient) =>
  queryClient.invalidateQueries({ queryKey: ['platform', 'audit'] });

// No optimistic updates: the list changes when the server has answered, and a mutation stays pending until the
// refetch it asks for is done (so a dialog stays unclosable until the rows are fresh).

/** `POST /api/platform/admins`: a repeat grant answers 200 with the entry, so it ends like a new one. */
export function useGrantPlatformAdmin(): UseMutationResult<PlatformAdminDto, ApiError, GrantPlatformAdminRequest> {
  const queryClient = useQueryClient();
  return useMutation<PlatformAdminDto, ApiError, GrantPlatformAdminRequest>({
    mutationFn: (body) => api.platform.grantAdmin({ body }),
    onSuccess: () =>
      Promise.all([queryClient.invalidateQueries({ queryKey: platformKeys.adminsAll() }), refreshAudit(queryClient)]),
  });
}

/**
 * `DELETE /api/platform/admins/:adminId`. `own` is the caller's own entry: they are no longer an admin, so the cached
 * access answers go (the next read asks the API) and the list is not fetched again (they leave the area). A 404 or 409
 * means the list changed behind the page: it is fetched again.
 */
export function useRevokePlatformAdmin(): UseMutationResult<void, ApiError, { adminId: string; own: boolean }> {
  const queryClient = useQueryClient();
  return useMutation<void, ApiError, { adminId: string; own: boolean }>({
    mutationFn: async ({ adminId }) => {
      await api.platform.revokeAdmin({ params: { adminId } });
    },
    onSuccess: async (_none, { own }) => {
      if (own) {
        await queryClient.cancelQueries({ queryKey: accessKeys.platform(), exact: true });
        queryClient.removeQueries({ queryKey: accessKeys.session(), exact: true });
        queryClient.removeQueries({ queryKey: accessKeys.platform(), exact: true });
        return;
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: platformKeys.adminsAll() }),
        refreshAudit(queryClient),
      ]);
    },
    onError: async (e) => {
      if (e instanceof ApiError && (e.status === 404 || e.status === 409)) {
        await queryClient.invalidateQueries({ queryKey: platformKeys.adminsAll() });
      }
    },
  });
}

/**
 * `POST /api/platform/orgs/:orgId/suspend` or `…/reactivate`. The answer is the new detail: it is the cached org at
 * once, and the directory pages (and the org lists under them) are fetched again. A repeat answers 200 like a change.
 */
export function useSetOrgStatus(
  orgId: string,
): UseMutationResult<PlatformOrgDetailDto, ApiError, { to: OrgStatus; reason: string }> {
  const queryClient = useQueryClient();
  return useMutation<PlatformOrgDetailDto, ApiError, { to: OrgStatus; reason: string }>({
    mutationFn: ({ to, reason }) =>
      to === 'suspended'
        ? api.platform.suspendOrg({ params: { orgId }, body: { reason } })
        : api.platform.reactivateOrg({ params: { orgId }, body: { reason } }),
    onSuccess: async (detail) => {
      queryClient.setQueryData(platformKeys.org(orgId), detail);
      // The detail was just set from the answer: only the lists (and other orgs' details) are fetched again.
      const own = platformKeys.org(orgId);
      await queryClient.invalidateQueries({
        queryKey: platformKeys.orgsAll(),
        predicate: (q) => !(q.queryKey.length === own.length && q.queryKey.every((part, i) => part === own[i])),
      });
      await refreshAudit(queryClient);
    },
  });
}

/**
 * `PATCH /api/platform/orgs/:orgId`: the answer is the new detail and becomes the cached org at once; the directory
 * pages (and other orgs' details) and the caller's own org list are fetched again. No navigation: the page stays.
 */
export function useUpdatePlatformOrg(
  orgId: string,
): UseMutationResult<PlatformOrgDetailDto, ApiError, UpdateOrgRequest> {
  const queryClient = useQueryClient();
  return useMutation<PlatformOrgDetailDto, ApiError, UpdateOrgRequest>({
    mutationFn: (body) => api.platform.updateOrg({ params: { orgId }, body }),
    onSuccess: async (detail) => {
      queryClient.setQueryData(platformKeys.org(orgId), detail);
      const own = platformKeys.org(orgId);
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: platformKeys.orgsAll(),
          predicate: (q) => !(q.queryKey.length === own.length && q.queryKey.every((part, i) => part === own[i])),
        }),
        queryClient.invalidateQueries({ queryKey: orgsQuery.queryKey }),
        refreshAudit(queryClient),
      ]);
    },
  });
}

/**
 * Both assignment changes end the same way: everything under `['platform', 'orgs']` except the project lists is
 * fetched again (this org's members first among them, and the directory's owner column when an Owner came or went).
 * The project lists are left: an assignment never changes them, and the all-projects query is a loop of page requests.
 * The mutation stays pending until that is done, so a dialog stays unclosable until the rows are fresh.
 */
const refreshAfterAssignment = (queryClient: QueryClient) =>
  Promise.all([
    queryClient.invalidateQueries({
      queryKey: platformKeys.orgsAll(),
      // `['platform', 'orgs', orgId, 'projects', …]`: the list name sits at index 3.
      predicate: (q) => q.queryKey[3] !== 'projects',
    }),
    refreshAudit(queryClient),
  ]);

/** `POST /api/platform/orgs/:orgId/assignments`: a repeat returns the same assignment, so it ends like a new one. */
export function useAddPlatformAssignment(
  orgId: string,
): UseMutationResult<PlatformAssignmentDto, ApiError, CreateAssignmentRequest> {
  const queryClient = useQueryClient();
  return useMutation<PlatformAssignmentDto, ApiError, CreateAssignmentRequest>({
    mutationFn: (body) => api.platform.createAssignment({ params: { orgId }, body }),
    onSuccess: () => refreshAfterAssignment(queryClient),
  });
}

/**
 * `DELETE /api/platform/orgs/:orgId/assignments/:assignmentId`. Removing the org's last Owner is allowed here. A 404
 * means the assignment is already gone: the members are fetched again.
 */
export function useRemovePlatformAssignment(
  orgId: string,
): UseMutationResult<void, ApiError, { assignmentId: string }> {
  const queryClient = useQueryClient();
  return useMutation<void, ApiError, { assignmentId: string }>({
    mutationFn: async ({ assignmentId }) => {
      await api.platform.removeAssignment({ params: { orgId, assignmentId } });
    },
    onSuccess: () => refreshAfterAssignment(queryClient),
    onError: async (e) => {
      if (e instanceof ApiError && e.status === 404) await refreshAfterAssignment(queryClient);
    },
  });
}

/**
 * The three invitation changes end the same way: this org's invitation pages and the platform audit log are fetched
 * again. A resend or revoke refetches on failure too: a 409 means the row changed elsewhere, so the list shows its new
 * status. The mutation stays pending until that is done.
 */
const refreshInvitations = (queryClient: QueryClient, orgId: string) =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: [...platformKeys.org(orgId), 'invitations'] }),
    refreshAudit(queryClient),
  ]);

/** `POST /api/platform/orgs/:orgId/invitations`. The answer is not cached: the link is built from its id when shown. */
export function useCreatePlatformInvitation(
  orgId: string,
): UseMutationResult<PlatformInvitationDto, ApiError, CreateInvitationRequest> {
  const queryClient = useQueryClient();
  return useMutation<PlatformInvitationDto, ApiError, CreateInvitationRequest>({
    mutationFn: (body) => api.platform.createInvitation({ params: { orgId }, body }),
    onSuccess: () => refreshInvitations(queryClient, orgId),
  });
}

/** `POST /api/platform/orgs/:orgId/invitations/:invitationId/resend`: the variable is the invitation id. */
export function useResendPlatformInvitation(orgId: string): UseMutationResult<PlatformInvitationDto, ApiError, string> {
  const queryClient = useQueryClient();
  return useMutation<PlatformInvitationDto, ApiError, string>({
    mutationFn: (invitationId) => api.platform.resendInvitation({ params: { orgId, invitationId } }),
    onSettled: () => refreshInvitations(queryClient, orgId),
  });
}

/** `DELETE /api/platform/orgs/:orgId/invitations/:invitationId`: the variable is the invitation id. */
export function useRevokePlatformInvitation(orgId: string): UseMutationResult<void, ApiError, string> {
  const queryClient = useQueryClient();
  return useMutation<void, ApiError, string>({
    mutationFn: async (invitationId) => {
      await api.platform.removeInvitation({ params: { orgId, invitationId } });
    },
    onSettled: () => refreshInvitations(queryClient, orgId),
  });
}

const PAGE_ONE = { page: 1, pageSize: 20 } as const;

/** The saved template the page works on: the first row of the cached list, or none while the default is in force. */
const savedTemplate = (queryClient: QueryClient, purpose: PromptPurpose): PromptTemplateDto | undefined =>
  queryClient.getQueryData<Page<PromptTemplateDto>>(platformKeys.promptTemplates(purpose))?.items[0];

const refreshTemplates = (queryClient: QueryClient, purpose: PromptPurpose) =>
  queryClient.invalidateQueries({ queryKey: platformKeys.promptTemplates(purpose) });

/**
 * Saves the prompt of one purpose: `POST /api/platform/prompt-templates` while the cached list is empty, otherwise
 * `PUT …/:templateId` on its first item. The answer becomes the cached list at once; the list and the audit log are
 * fetched again. A 409 on create means another admin saved first: the list is fetched again, so the next Save is a PUT.
 */
export function useSavePromptTemplate(purpose: PromptPurpose): UseMutationResult<PromptTemplateDto, ApiError, string> {
  const queryClient = useQueryClient();
  return useMutation<PromptTemplateDto, ApiError, string>({
    mutationFn: (template) => {
      const saved = savedTemplate(queryClient, purpose);
      return saved
        ? api.platformPromptTemplates.update({ params: { templateId: saved.id }, body: { template } })
        : api.platformPromptTemplates.create({ body: { purpose, template } });
    },
    onSuccess: async (dto) => {
      queryClient.setQueryData<Page<PromptTemplateDto>>(platformKeys.promptTemplates(purpose), (old) => ({
        ...(old ?? PAGE_ONE),
        items: [dto],
        total: 1,
      }));
      await Promise.all([refreshTemplates(queryClient, purpose), refreshAudit(queryClient)]);
    },
    onError: async (e) => {
      if (e instanceof ApiError && e.status === 409) await refreshTemplates(queryClient, purpose);
    },
  });
}

/**
 * Restores the built-in default of one purpose by deleting its saved template (`DELETE …/:templateId`), then reads the list again.
 * With the default already in force nothing is sent. A 404 means it is already gone: the list is read again and the
 * call ends as `unchanged`, with no error. Only `restored` is a change worth a confirmation.
 */
export function useRestorePromptTemplate(
  purpose: PromptPurpose,
): UseMutationResult<'restored' | 'unchanged', ApiError, void> {
  const queryClient = useQueryClient();
  return useMutation<'restored' | 'unchanged', ApiError, void>({
    mutationFn: async () => {
      const saved = savedTemplate(queryClient, purpose);
      if (!saved) return 'unchanged';
      try {
        await api.platformPromptTemplates.remove({ params: { templateId: saved.id } });
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 404)) throw e;
        await refreshTemplates(queryClient, purpose);
        return 'unchanged';
      }
      await Promise.all([refreshTemplates(queryClient, purpose), refreshAudit(queryClient)]);
      return 'restored';
    },
  });
}

/** `POST /api/platform/prompt-previews`: renders the text of one purpose with sample values. Nothing is saved or cached. */
export function usePreviewPrompt(purpose: PromptPurpose): UseMutationResult<PromptPreviewResponse, ApiError, string> {
  return useMutation<PromptPreviewResponse, ApiError, string>({
    mutationFn: (template) => api.platformPromptPreviews.create({ body: { purpose, template } }),
  });
}
