import { PluginError, type ConnectionContext, type PodAccess, type PodAccessRun } from '@agentdesk/plugin-sdk';
import { issueKey } from './client';

/** The two addresses a connection stores: the site itself, or the Atlassian gateway for a scoped token. */
const SITE = /^https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.atlassian\.net$/;
const GATEWAY = /^https:\/\/api\.atlassian\.com\/ex\/jira\/[A-Za-z0-9-]+$/;

const HELP =
  'Jira board: the base address is in $JIRA_API_BASE and the token in $JIRA_API_TOKEN (any user name). Read your issue: curl -su "agent:$JIRA_API_TOKEN" "$JIRA_API_BASE/rest/api/2/issue/<issue key>". Its comments: add /comment. Post a comment: curl -su "agent:$JIRA_API_TOKEN" -H "Content-Type: application/json" -d \'{"body":"text"}\' "$JIRA_API_BASE/rest/api/2/issue/<issue key>/comment".';

function ownIssue(boardPath: string, ticketRef: string): boolean {
  try {
    issueKey(boardPath, ticketRef);
    return true;
  } catch (e) {
    if (e instanceof PluginError) return false;
    throw e;
  }
}

/**
 * What a run pod may reach on Jira: its own issue and that issue's comments. The broker signs each request with the
 * account email and the token; the pod holds only a placeholder, and never the email.
 */
export function jiraPodAccess(ctx: ConnectionContext, run: PodAccessRun): PodAccess | null {
  const { email, apiToken } = ctx.credential;
  const stored = ctx.config.apiBase;
  if (!email || !apiToken || run.boardPath === null || run.ticketRef === null) return null;
  if (typeof stored !== 'string' || !ownIssue(run.boardPath, run.ticketRef)) return null;
  const base = stored.replace(/\/+$/, '');
  if (!SITE.test(base) && !GATEWAY.test(base)) return null;
  const url = new URL(base);
  const prefix = url.pathname.replace(/\/+$/, '');
  const credentialId = 'token';
  const attach = { kind: 'basic' as const, username: email };
  const issues = [2, 3].map((v) => `${prefix}/rest/api/${v}/issue/{ticketRef}`);
  return {
    credentials: [{ id: credentialId, value: apiToken }],
    routes: [
      { credentialId, hosts: [url.host], methods: ['GET'], paths: issues, attach },
      { credentialId, hosts: [url.host], methods: ['GET', 'POST'], paths: issues.map((p) => `${p}/comment`), attach },
    ],
    env: [{ name: 'JIRA_API_TOKEN', credentialId }],
    vars: [{ name: 'JIRA_API_BASE', value: base }],
    help: HELP,
  };
}
