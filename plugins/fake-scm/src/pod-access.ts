import type { ConnectionContext, PodAccess, PodAccessRun } from '@agentdesk/plugin-sdk';

/** Where the dev fake host serves the fake SCM and the fake board (Task 73's handlers). */
export const FAKE_SCM_HOST_PATH_PREFIX = '/scm';
export const FAKE_BOARD_HOST_PATH_PREFIX = '/board';
export const DEFAULT_FAKE_HOSTS_PORT = 3443;

const hostOf = (port: number): string => `localhost:${port}`;

/** The fake SCM: the run repo's info, push and change requests, plus the echo endpoint, with the workspace token. */
export function fakeCodePodAccess(i: { run: PodAccessRun; workspaceToken: string; hostsPort: number }): PodAccess {
  const hosts = [hostOf(i.hostsPort)];
  const attach = { kind: 'header', name: 'Authorization', prefix: 'Bearer ' } as const;
  const routes: PodAccess['routes'] = [
    { credentialId: 'workspace', hosts, methods: ['GET'], paths: [`${FAKE_SCM_HOST_PATH_PREFIX}/echo`], attach },
  ];
  if (i.run.repoPath !== null) {
    routes.push({
      credentialId: 'workspace',
      hosts,
      methods: ['GET', 'POST'],
      paths: [`${FAKE_SCM_HOST_PATH_PREFIX}/{repoPath}`, `${FAKE_SCM_HOST_PATH_PREFIX}/{repoPath}/**`],
      attach,
    });
    routes.push({
      credentialId: 'workspace',
      hosts,
      methods: ['POST'],
      paths: [`${FAKE_SCM_HOST_PATH_PREFIX}/graphql`],
      attach,
    });
  }
  return {
    credentials: [{ id: 'workspace', value: i.workspaceToken }],
    routes,
    env: [{ name: 'GH_TOKEN', credentialId: 'workspace', placeholderPrefix: 'fake-' }],
    ...(i.run.repoPath === null
      ? {}
      : {
          commentReplies: hosts.map((host) => ({
            host,
            path: `${FAKE_SCM_HOST_PATH_PREFIX}/{repoPath}/comments`,
            at: ['id'],
            id: '^([\\w-]+)$',
          })),
          changeRequestReplies: hosts.map((host) => ({
            host,
            path: `${FAKE_SCM_HOST_PATH_PREFIX}/{repoPath}/pulls`,
            at: ['url'],
          })),
        }),
  };
}

/** The fake board: the run ticket's card and comments, plus the echo endpoint, with the key and token as query values. */
export function fakeBoardPodAccess(i: {
  ctx: ConnectionContext;
  run: PodAccessRun;
  hostsPort: number;
}): PodAccess | null {
  const { boardPath, ticketRef } = i.run;
  if (boardPath === null || ticketRef === null) return null;
  const hosts = [hostOf(i.hostsPort)];
  const parts = [
    { id: 'key', value: i.ctx.credential.apiKey },
    { id: 'token', value: i.ctx.credential.token },
  ].flatMap((c) => (c.value ? [{ id: c.id, value: c.value }] : []));
  const first = parts[0];
  if (!first) return null;
  const base = `${FAKE_BOARD_HOST_PATH_PREFIX}/{boardPath}/{ticketRef}`;
  return {
    credentials: parts,
    routes: parts.map((c) => ({
      credentialId: c.id,
      hosts,
      methods: ['GET', 'POST'] as ('GET' | 'POST')[],
      paths: [`${FAKE_BOARD_HOST_PATH_PREFIX}/echo`, base, `${base}/**`],
      attach: { kind: 'query' as const, name: c.id },
    })),
    env: [{ name: 'FAKE_BOARD_TOKEN', credentialId: first.id, placeholderPrefix: 'fake-' }],
  };
}
