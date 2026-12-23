import { swapOnly } from '@agentdesk/plugin-sdk/testkit';
import { PodAccessSchema, type ConnectionContext, type PodAccessRun } from '@agentdesk/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { jiraPodAccess } from '../src/pod-access';

const EMAIL = 'a+b@example.test';
const TOKEN = 'ATATT3invented0jira0token000000000000';
const SITE = 'https://acme.atlassian.net';
const GATEWAY = 'https://api.atlassian.com/ex/jira/11111111-2222-4333-8444-555555555555';
const run: PodAccessRun = { repoPath: null, ticketRef: 'WID-12', boardPath: 'WID' };

function ctx(apiBase: string = SITE, credential: Record<string, string> = { email: EMAIL, apiToken: TOKEN }) {
  const out: ConnectionContext = {
    connectionId: 'c1',
    externalId: 'x',
    config: { apiBase, siteUrl: SITE },
    credential,
  };
  return out;
}

describe('jira podAccess', () => {
  it('reads the issue and reads and posts its comments, for API v2 and v3', () => {
    const a = swapOnly(jiraPodAccess(ctx(), run));
    expect(PodAccessSchema.safeParse(a).success).toBe(true);
    expect(a?.credentials).toEqual([{ id: 'token', value: TOKEN }]);
    for (const r of a?.routes ?? []) {
      expect(r.hosts).toEqual(['acme.atlassian.net']);
      expect(r.attach).toEqual({ kind: 'basic', username: EMAIL });
    }
    expect((a?.routes ?? []).map((r) => [r.methods, r.paths])).toEqual([
      [['GET'], ['/rest/api/2/issue/{ticketRef}', '/rest/api/3/issue/{ticketRef}']],
      [
        ['GET', 'POST'],
        ['/rest/api/2/issue/{ticketRef}/comment', '/rest/api/3/issue/{ticketRef}/comment'],
      ],
    ]);
  });

  it('keeps the gateway path of a scoped token as the prefix', () => {
    const a = swapOnly(jiraPodAccess(ctx(GATEWAY), run));
    expect(a?.routes.every((r) => r.hosts[0] === 'api.atlassian.com')).toBe(true);
    const prefix = new URL(GATEWAY).pathname;
    expect(a?.routes[0]?.paths[0]).toBe(`${prefix}/rest/api/2/issue/{ticketRef}`);
  });

  it('never doubles the slash after a stored address that ends in one', () => {
    for (const base of [`${SITE}/`, `${GATEWAY}//`]) {
      const a = swapOnly(jiraPodAccess(ctx(base), run));
      expect(a?.routes.flatMap((r) => r.paths).some((p) => p.includes('//'))).toBe(false);
      expect(a?.vars?.[0]?.value.endsWith('/')).toBe(false);
    }
  });

  it('gives the pod the token placeholder, the address and the help text, and never the email', () => {
    const a = swapOnly(jiraPodAccess(ctx(), run));
    expect(a?.env).toEqual([{ name: 'JIRA_API_TOKEN', credentialId: 'token' }]);
    expect(a?.vars).toEqual([{ name: 'JIRA_API_BASE', value: SITE }]);
    expect(a?.help).toContain('$JIRA_API_BASE/rest/api/2/issue/<issue key>/comment');
    expect(JSON.stringify([a?.env, a?.vars, a?.help])).not.toContain(EMAIL);
    expect(JSON.stringify([a?.env, a?.vars, a?.help])).not.toContain(TOKEN);
  });

  it('gives nothing without the run facts, the credential or an Atlassian address', () => {
    expect(jiraPodAccess(ctx(), { ...run, boardPath: null })).toBeNull();
    expect(jiraPodAccess(ctx(), { ...run, ticketRef: null })).toBeNull();
    expect(jiraPodAccess(ctx(SITE, { apiToken: TOKEN }), run)).toBeNull();
    expect(jiraPodAccess(ctx(SITE, { email: EMAIL }), run)).toBeNull();
    for (const base of [
      '',
      'http://acme.atlassian.net',
      'https://acme.atlassian.net/wiki',
      'https://acme.atlassian.net:8443',
      'https://evil.example.test',
      'https://atlassian.net.evil.example.test',
      'https://api.atlassian.com/ex/jira/',
      'https://api.atlassian.com/ex/confluence/1',
    ]) {
      expect(jiraPodAccess(ctx(base), run)).toBeNull();
    }
  });

  it("gives nothing for another project's issue key", () => {
    expect(jiraPodAccess(ctx(), { ...run, ticketRef: 'OTHER-12' })).toBeNull();
    expect(jiraPodAccess(ctx(), { ...run, ticketRef: '12' })).toBeNull();
  });
});
