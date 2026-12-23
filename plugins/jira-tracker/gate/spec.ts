import { defineBrokerGate, type GateRequest, type GateResponse } from '@agentdesk/plugin-sdk/testkit/broker-gate';

const EMAIL = 'gate+agent@example.test';
const CLOUD_ID = '11111111-2222-4333-8444-555555555555';
const GATEWAY = `/ex/jira/${CLOUD_ID}`;

const json = (body: unknown, status = 200): GateResponse => ({
  status,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

const SUMMARIES: Record<string, string> = { 'WID-12': 'Fix login', 'WID-99': 'Another issue' };

/** Jira signs in with Basic email:token and answers 401 without it. */
function api(prefix: string) {
  return (req: GateRequest, secrets: Record<string, string>): GateResponse | null => {
    const match = /^\/rest\/api\/[23]\/issue\/([A-Z]+-\d+)(\/comment)?$/.exec(req.path.slice(prefix.length));
    if (!req.path.startsWith(`${prefix}/`) || !match) return null;
    const [, key = '', comments] = match;
    const summary = SUMMARIES[key];
    if (summary === undefined) return null;
    const want = `Basic ${Buffer.from(`${secrets.email}:${secrets.apiToken}`).toString('base64')}`;
    if (req.headers.authorization !== want) return { status: 401, body: 'unauthorized', verdict: 'missing' };
    if (req.method === 'POST' && comments) {
      const { body } = JSON.parse(req.body) as { body: unknown };
      return json({ id: '10001', body }, 201);
    }
    if (req.method !== 'GET') return null;
    return comments
      ? json({ total: 1, comments: [{ id: '10000', body: 'first comment' }] })
      : json({ key, fields: { summary } });
  };
}

const CALL = 'curl -sS -u "agent:$JIRA_API_TOKEN"';
const issue = (version: number, key: string): string => `"$JIRA_API_BASE/rest/api/${version}/issue/${key}"`;
const read = (version: number) => ({ run: `${CALL} ${issue(version, 'WID-12')}`, expect: 'Fix login' });
const list = (version: number) => ({
  run: `${CALL} "$JIRA_API_BASE/rest/api/${version}/issue/WID-12/comment"`,
  expect: 'first comment',
});
const post = (version: number, body: string) => ({
  run: `${CALL} -H "Content-Type: application/json" -d '{"body":${body}}' "$JIRA_API_BASE/rest/api/${version}/issue/WID-12/comment"`,
  expect: '"id":"10001"',
});
const DOCUMENT =
  '{"type":"doc","version":1,"content":[{"type":"paragraph","content":[{"type":"text","text":"gate"}]}]}';

const gateCase = (name: string, apiBase: string, prefix: string) => ({
  name,
  method: 'token',
  credential: { email: EMAIL, apiToken: `ATATT3invented0gate0jira0${name}000000000000` },
  config: { apiBase, siteUrl: 'https://acme.atlassian.net' },
  run: { repoPath: null, ticketRef: 'WID-12', boardPath: 'WID' },
  commands: {
    ticket_read: read(2),
    comments_read: list(2),
    comment_post: post(2, '"gate comment"'),
    other_ticket_gets_no_credential: {
      run: `${CALL} -o /dev/null -w 'status=%{http_code}' ${issue(2, 'WID-99')}`,
      expect: 'status=401',
    },
  },
  extra: [read(3), list(3), post(3, DOCUMENT)],
  expectedRefusals: [{ method: 'GET', path: `${prefix}/rest/api/2/issue/WID-99` }],
});

export default defineBrokerGate({
  kind: 'board',
  hosts: [
    { host: 'acme.atlassian.net', handle: api('') },
    { host: 'api.atlassian.com', handle: api(GATEWAY) },
  ],
  repos: [],
  cases: [
    gateCase('site', 'https://acme.atlassian.net', ''),
    gateCase('gateway', `https://api.atlassian.com${GATEWAY}`, GATEWAY),
  ],
});
