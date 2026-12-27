import {
  defineBrokerGate,
  type GateCommand,
  type GateRequest,
  type GateResponse,
} from '@agentdesk/plugin-sdk/testkit/broker-gate';
import { MERGE_REQUEST_LINK } from '../src/code';

const json = (body: unknown, status = 200): GateResponse => ({
  status,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});
const NOT_FOUND: GateResponse = { status: 404, body: '{"message":"404 Not Found"}', verdict: 'missing' };

/** The two instances the cases use: gitlab.com, and a self-hosted one under a path prefix. */
const CLOUD = { host: 'gitlab.com', prefix: '', repo: 'acme/tools' };
const SELF_HOSTED = { host: 'git.example.test', prefix: '/gl', repo: 'acme/site' };
const INSTANCES = [CLOUD, SELF_HOSTED];

const WHEN = '2026-12-01T10:00:00Z';
const AUTHOR = { id: 7, username: 'gate-user', name: 'Gate User', state: 'active' };

/** The issue, the merge request and their notes, shaped as API v4 answers them. */
function work(base: string, repo: string, path: string, method: string): GateResponse | null {
  const issue = {
    id: 12,
    iid: 12,
    project_id: 1,
    issue_type: 'issue',
    title: 'Fix login',
    description: 'Please fix the login',
    state: 'opened',
    author: AUTHOR,
    assignees: [],
    labels: [],
    created_at: WHEN,
    updated_at: WHEN,
    web_url: `${base}/${repo}/-/issues/12`,
    user_notes_count: 1,
  };
  const change = {
    id: 1,
    iid: 1,
    project_id: 1,
    source_project_id: 1,
    target_project_id: 1,
    title: 'Gate change',
    description: 'gate',
    state: 'opened',
    author: AUTHOR,
    assignees: [],
    reviewers: [],
    labels: [],
    source_branch: 'gate',
    target_branch: 'main',
    created_at: WHEN,
    updated_at: WHEN,
    web_url: `${base}/${repo}/-/merge_requests/1`,
    sha: 'a'.repeat(40),
    diff_refs: { base_sha: 'b'.repeat(40), head_sha: 'a'.repeat(40), start_sha: 'b'.repeat(40) },
  };
  const note = (body: string, id: number) => ({
    id,
    body,
    author: AUTHOR,
    system: false,
    created_at: WHEN,
    updated_at: WHEN,
  });
  const own = `/api/v4/projects/${encodeURIComponent(repo)}`;
  if (!path.startsWith(`${own}/`)) return null;
  const rest = path.slice(own.length);
  const on = /^\/(issues\/12|merge_requests\/1)/.exec(rest)?.[1];
  const notes = (body: string): GateResponse | null => {
    const id = on?.startsWith('issues') ? 12 : 1;
    const created = on?.startsWith('issues') ? 98 : 99;
    if (rest === `/${on}/notes`) return method === 'POST' ? json(note('gate', created), 201) : json([note(body, 1)]);
    if (rest === `/${on}/discussions`) {
      return method === 'POST'
        ? json({ id: `d${created}`, notes: [note('gate', created)] }, 201)
        : json([{ id: `d${id}`, individual_note: true, notes: [note(body, 1)] }]);
    }
    return null;
  };
  if (on === 'issues/12') return rest === '/issues/12' ? json(issue) : notes('a first note');
  if (on === 'merge_requests/1') {
    if (rest === '/merge_requests/1') return json(change);
    const diff = { old_path: 'x', new_path: 'x', diff: '@@ -0,0 +1 @@\n+gate diff line\n', new_file: false };
    if (rest === '/merge_requests/1/diffs') return json([diff]);
    if (rest === '/merge_requests/1/versions') {
      return json([
        { id: 1, base_commit_sha: 'b'.repeat(40), head_commit_sha: 'a'.repeat(40), start_commit_sha: 'b'.repeat(40) },
      ]);
    }
    if (rest === '/merge_requests/1/versions/1') return json({ id: 1, diffs: [diff] });
    if (rest === '/merge_requests/1/approvals' || rest === '/merge_requests/1/approval_state') {
      return json({ approved_by: [], rules: [] });
    }
    return notes('a review note');
  }
  const lists: Record<string, unknown> = {
    '/repository/tree': [{ name: 'README.md', type: 'blob' }],
    '/labels': [{ name: 'gate-label' }],
    '/milestones': [{ title: 'gate-milestone' }],
    '/pipelines': [{ id: 5, ref: 'gate-pipeline' }],
    '/pipelines/5': { id: 5, ref: 'gate-pipeline' },
    '/jobs': [{ id: 6, name: 'gate-job' }],
    '/jobs/6': { id: 6, name: 'gate-job' },
  };
  if (method === 'GET' && rest in lists) return json(lists[rest]);
  if (rest === '/merge_requests') return method === 'POST' ? json(change, 201) : json([change]);
  return null;
}

function api(prefix: string, repo: string) {
  return (req: GateRequest, secrets: Record<string, string>): GateResponse | null => {
    if (!req.path.startsWith(`${prefix}/api/`)) return null;
    const path = req.path.slice(prefix.length);
    const own = `/api/v4/projects/${encodeURIComponent(repo)}`;
    if (req.method === 'GET' && path === '/api/v4/projects/acme%2Fpublic-lib/releases')
      return json([{ tag_name: 'v1' }]);
    const signedIn =
      req.headers['private-token'] === secrets.token || req.headers.authorization === `Bearer ${secrets.token}`;
    if (!signedIn) return NOT_FOUND;
    // The token would open the other project: only the broker keeps the run away from it.
    if (path === '/api/v4/projects/acme%2Fother') return json({ path_with_namespace: 'acme/other' });
    if (req.method === 'GET' && path === '/api/v4/user') return json({ id: 7, username: 'gate-user' });
    if (req.method === 'POST' && path === '/api/graphql')
      return json({ data: { currentUser: { username: 'gate-user' } } });
    if (req.method === 'GET' && path === own) {
      const web = `https://${req.host}${prefix}/${repo}`;
      return json({
        id: 1,
        path_with_namespace: repo,
        default_branch: 'main',
        web_url: web,
        http_url_to_repo: `${web}.git`,
        merge_requests_enabled: true,
      });
    }
    return work(`https://${req.host}${prefix}`, repo, path, req.method);
  };
}

const git = {
  clone: {
    run: 'git clone -q "$(git remote get-url origin)" /tmp/clone && git -C /tmp/clone log --oneline',
    expect: 'first',
  },
  fetch: { run: 'git fetch -q origin main && echo fetched', expect: 'fetched' },
  push: {
    run: 'git commit -q --allow-empty -m gate && git push -q origin HEAD:refs/heads/gate && echo pushed',
    expect: 'pushed',
  },
};

/** What the gate's broker saw this pod create, asked on its health port: the commands below throw their output away. */
const COMMENT_IDS =
  'curl -sS --noproxy "*" -H "Authorization: Bearer $GATE_COLLECT_KEY" http://127.0.0.1:3129/comment-ids';
const hidden = (command: string): string => `${command} >/dev/null && ${COMMENT_IDS}`;
/** The links the gate's broker read from the pod's create replies: the real CLI's reply must match the plugin's rules. */
const CHANGE_LINKS = COMMENT_IDS.replace('/comment-ids', '/change-request-links');

/**
 * The real CLI must print the link as a line of its own, or the run cannot report what it created or edited
 * (`change-request-report.mjs`).
 */
const LINE_IS_LINK =
  'node -e \'const r=new RegExp("^(?:"+process.argv[1]+")$");process.exit(require("fs").readFileSync(0,"utf8").split("\\n").some((l)=>r.test(l.trim()))?0:1)\'';
const linked = (command: string): GateCommand => ({
  run: `out="$(${command} 2>&1)" && printf '%s\\n' "$out" && ${LINE_IS_LINK} '${MERGE_REQUEST_LINK}' <<< "$out" && echo link-line`,
  expect: 'link-line',
});

const gateCase = (name: string, instance: typeof CLOUD, config: Record<string, unknown>) => {
  const { host, prefix, repo } = instance;
  const base = `https://${host}${prefix}`;
  const curl = (path: string, extra = ''): string =>
    `curl -sS -H "PRIVATE-TOKEN: $GITLAB_TOKEN" ${extra} "${base}/api/v4${path}"`;
  return {
    name,
    method: name,
    credential: { token: `glpat-invented0gate0${name}000000` },
    config,
    run: { repoPath: repo, ticketRef: '12', boardPath: null },
    commands: {
      ...git,
      issue_read: { run: 'glab issue view 12 --comments', expect: 'a first note' },
      issue_comment: { run: hidden('glab issue note 12 -m gate'), expect: '"98"' },
      change_read: { run: 'glab mr view 1 --comments && glab mr diff 1 && glab mr list', expect: 'gate diff line' },
      change_create: linked(
        'glab mr create --title gate --description gate --source-branch gate --target-branch main --yes',
      ),
      change_edit: linked('glab mr update 1 --title gate2'),
      change_comment: { run: hidden('glab mr note 1 -m gate'), expect: '"99"' },
      public_read_elsewhere: {
        run: `curl -fsS ${base}/api/v4/projects/acme%2Fpublic-lib/releases && git clone -q ${base}/acme/public-lib.git /tmp/lib && echo " cloned"`,
        expect: '"tag_name":"v1"}] cloned',
      },
      other_repo_gets_no_credential: {
        run: curl('/projects/acme%2Fother', "-o /dev/null -w 'status=%{http_code}'"),
        expect: 'status=404',
      },
    },
    extra: [
      { run: 'glab api user', expect: 'gate-user' },
      { run: "glab api graphql -f query='query { currentUser { username } }'", expect: 'gate-user' },
      ...[
        ['repository/tree', 'README.md'],
        ['labels', 'gate-label'],
        ['milestones', 'gate-milestone'],
        ['pipelines', 'gate-pipeline'],
        ['pipelines/5', 'gate-pipeline'],
        ['jobs', 'gate-job'],
        ['jobs/6', 'gate-job'],
      ].map(([path, expected]) => ({ run: `glab api projects/:fullpath/${path}`, expect: expected! })),
      { run: curl(`/projects/${encodeURIComponent(repo)}`), expect: `"path_with_namespace":"${repo}"` },
      {
        run: `glab mr create --title gate --description gate --source-branch gate --target-branch main --yes >/dev/null 2>&1 && ${CHANGE_LINKS}`,
        expect: `${base}/${repo}/-/merge_requests/1`,
      },
    ],
    expectedRefusals: [{ method: 'GET', path: `${prefix}/api/v4/projects/acme%2Fother` }],
  };
};

export default defineBrokerGate({
  kind: 'code',
  hosts: INSTANCES.map(({ host, prefix, repo }) => ({ host, handle: api(prefix, repo) })),
  repos: INSTANCES.flatMap(({ host, prefix, repo }) => {
    const under = prefix === '' ? '' : `${prefix.slice(1)}/`;
    return [
      { host, path: `${under}${repo}`, credentialKey: 'token', username: 'oauth2' },
      { host, path: `${under}acme/public-lib`, credentialKey: null, username: 'oauth2' },
    ];
  }),
  cases: [gateCase('bot', CLOUD, {}), gateCase('pat', SELF_HOSTED, { GITLAB_BASE_URL: 'https://git.example.test/gl' })],
});
