import type { ConnectionContext, PodAccess, PodAccessRun } from '@agentdesk/plugin-sdk';

const TRELLO_HOST = 'api.trello.com';

/**
 * What a run pod may reach on Trello: its own card (read, with its actions, and comment) and its board (read). The
 * key and token are the connection's; the broker adds each as a query parameter, so the pod only holds placeholders.
 * No card or board in the run, or an incomplete credential, means no access.
 */
export function trelloPodAccess(ctx: ConnectionContext, run: PodAccessRun): PodAccess | null {
  const { apiKey, token } = ctx.credential;
  if (!apiKey || !token || run.ticketRef === null || run.boardPath === null) return null;
  const reads = [
    '/1/cards/{ticketRef}',
    '/1/cards/{ticketRef}/actions',
    // Checklists and the attachment list of the run's own card.
    '/1/cards/{ticketRef}/**',
    '/1/boards/{boardPath}',
    '/1/boards/{boardPath}/cards/{ticketRef}',
  ];
  const comment = ['/1/cards/{ticketRef}/actions/comments'];
  const credentials = [
    { id: 'key', value: apiKey },
    { id: 'token', value: token },
  ];
  return {
    credentials,
    routes: credentials.flatMap((c) => {
      const attach = { kind: 'query' as const, name: c.id };
      const hosts = [TRELLO_HOST];
      return [
        { credentialId: c.id, hosts, methods: ['GET' as const], paths: reads, attach },
        { credentialId: c.id, hosts, methods: ['POST' as const], paths: comment, attach },
      ];
    }),
    env: [
      { name: 'TRELLO_API_KEY', credentialId: 'key' },
      { name: 'TRELLO_TOKEN', credentialId: 'token' },
    ],
  };
}
