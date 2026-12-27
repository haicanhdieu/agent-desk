import {
  defineBrokerGate,
  type GateCommand,
  type GateRequest,
  type GateResponse,
} from '@agentdesk/plugin-sdk/testkit/broker-gate';
import { PULL_LINK } from '../src/code';

const REPO = 'acme/widgets';
const API = 'https://api.github.com';

const json = (body: unknown, status = 200): GateResponse => ({
  status,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

/** GitHub takes a token as `Bearer` or `token`; without the right one a private path is 404. */
const signedIn = (req: GateRequest, secrets: Record<string, string>): boolean =>
  [`Bearer ${secrets.token}`, `token ${secrets.token}`].includes(String(req.headers.authorization));
const NOT_FOUND: GateResponse = { status: 404, body: '{"message":"Not Found"}', verdict: 'missing' };

const WHEN = '2026-12-01T10:00:00Z';
const AUTHOR = { login: 'gate-user', id: 'U_gate', name: 'Gate User' };
const EMPTY = { nodes: [], totalCount: 0 };
const NO_ITEMS = { totalCount: 0, nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
const ISSUE_URL = `https://github.com/${REPO}/issues/12`;
const PR_URL = `https://github.com/${REPO}/pull/1`;

const comments = (body: string) => ({
  nodes: [
    {
      id: 'IC_1',
      author: AUTHOR,
      authorAssociation: 'OWNER',
      body,
      createdAt: WHEN,
      includesCreatedEdit: false,
      isMinimized: false,
      minimizedReason: '',
      reactionGroups: [],
      url: `${ISSUE_URL}#issuecomment-1`,
      viewerDidAuthor: false,
    },
  ],
  totalCount: 1,
  pageInfo: { hasNextPage: false, endCursor: null },
});

const repository = {
  id: 'R_gate',
  databaseId: 1,
  name: 'widgets',
  nameWithOwner: REPO,
  owner: { login: 'acme' },
  sshUrl: `git@github.com:${REPO}.git`,
  url: `https://github.com/${REPO}`,
  hasIssuesEnabled: true,
  description: 'Widgets',
  hasWikiEnabled: false,
  viewerPermission: 'WRITE',
  defaultBranchRef: { name: 'main' },
  parent: null,
  mergeCommitAllowed: true,
  rebaseMergeAllowed: true,
  squashMergeAllowed: true,
};

const issue = {
  __typename: 'Issue',
  id: 'I_12',
  number: 12,
  url: ISSUE_URL,
  state: 'OPEN',
  stateReason: null,
  createdAt: WHEN,
  title: 'Fix login',
  body: 'Please fix the login',
  author: AUTHOR,
  milestone: null,
  assignees: EMPTY,
  labels: EMPTY,
  reactionGroups: [],
  issueType: null,
  parent: null,
  subIssues: EMPTY,
  subIssuesSummary: { total: 0, completed: 0, percentCompleted: 0 },
  blockedBy: EMPTY,
  blocking: EMPTY,
  issueDependenciesSummary: { blockedBy: 0, blocking: 0, totalBlockedBy: 0, totalBlocking: 0 },
  projectCards: EMPTY,
  projectItems: EMPTY,
  comments: comments('a first comment'),
};

const pull = (body: string) => ({
  id: 'PR_1',
  number: 1,
  url: PR_URL,
  title: 'Gate change',
  body,
  state: 'OPEN',
  closed: false,
  author: AUTHOR,
  createdAt: WHEN,
  autoMergeRequest: null,
  isDraft: false,
  maintainerCanModify: false,
  mergeable: 'MERGEABLE',
  additions: 1,
  deletions: 0,
  commits: { totalCount: 1, nodes: [] },
  baseRefName: 'main',
  headRefName: 'gate',
  headRepositoryOwner: { id: 'O_acme', login: 'acme', name: 'Acme' },
  headRepository: { id: 'R_gate', name: 'widgets', nameWithOwner: REPO },
  isCrossRepository: false,
  reviewRequests: EMPTY,
  reviews: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null }, totalCount: 0 },
  latestReviews: EMPTY,
  assignees: EMPTY,
  assignedActors: EMPTY,
  labels: EMPTY,
  milestone: null,
  projectCards: EMPTY,
  projectItems: EMPTY,
  reactionGroups: [],
  comments: comments('a review comment'),
  statusCheckRollup: { nodes: [] },
});

function graphql(req: GateRequest): GateResponse | null {
  const { query, variables } = JSON.parse(req.body) as {
    query: string;
    variables?: { input?: unknown };
  };
  const operation = /\b(?:query|mutation)\s+(\w+)/.exec(query)?.[1];
  const data = (value: unknown): GateResponse => json({ data: value });
  switch (operation) {
    case 'GateViewer':
      return data({ viewer: { login: 'gate-user' } });
    case 'RepositoryInfo':
      return data({ repository });
    case 'IssueByNumber':
      return data({ repository: { hasIssuesEnabled: true, issue } });
    case 'PullRequestByNumber':
      return data({ repository: { pullRequest: pull('gate') } });
    case 'IssueProjectItems':
      return data({ repository: { issue: { projectItems: NO_ITEMS } } });
    case 'PullRequestProjectItems':
      return data({ repository: { pullRequest: { projectItems: NO_ITEMS } } });
    case 'PullRequestForBranch':
      return data({ repository: { pullRequests: { nodes: [] }, defaultBranchRef: { name: 'main' } } });
    case 'PullRequestList':
      return data({
        repository: {
          pullRequests: { totalCount: 1, nodes: [pull('gate')], pageInfo: { hasNextPage: false, endCursor: null } },
        },
      });
    case 'PullRequestCreate':
      return data({ createPullRequest: { pullRequest: { id: 'PR_1', url: PR_URL } } });
    case 'PullRequestUpdate':
      return data({ updatePullRequest: { __typename: 'UpdatePullRequestPayload' } });
    case 'CommentCreate': {
      const onIssue = (variables?.input as { subjectId?: string } | undefined)?.subjectId === 'I_12';
      const url = onIssue ? `${ISSUE_URL}#issuecomment-98` : `${PR_URL}#issuecomment-99`;
      // GraphQL answers only what is asked: a CLI that does not ask for the url gives the broker nothing to read.
      const asksUrl = /commentEdge\s*\{\s*node\s*\{[^}]*\burl\b/.test(query);
      return data({ addComment: { commentEdge: { node: asksUrl ? { url } : {} } } });
    }
    default:
      return null;
  }
}

function api(req: GateRequest, secrets: Record<string, string>): GateResponse | null {
  if (req.method === 'GET' && req.path === '/repos/acme/public-lib/releases/latest') return json({ tag_name: 'v1' });
  const graph = req.method === 'POST' && req.path === '/graphql';
  const own = req.path === `/repos/${REPO}` || req.path.startsWith(`/repos/${REPO}/`);
  const other = req.path === '/repos/acme/other';
  if (!graph && !own && !other) return null;
  if (!signedIn(req, secrets)) return NOT_FOUND;
  if (graph) return graphql(req);
  // The token would open the other repository: only the broker keeps the run away from it.
  if (other) return json({ full_name: 'acme/other' });
  if (req.method === 'GET' && req.path === `/repos/${REPO}`) return json({ full_name: REPO });
  if (req.method === 'GET' && req.path === `/repos/${REPO}/issues/12`) return json({ number: 12, title: 'Fix login' });
  if (req.method === 'GET' && req.path === `/repos/${REPO}/pulls/1`) {
    return { status: 200, headers: { 'content-type': 'text/plain' }, body: 'diff --git a/x b/x\n+gate diff line\n' };
  }
  if (req.method === 'GET' && req.path === `/repos/${REPO}/readme`) return json({ message: 'Not Found' }, 404);
  return null;
}

const curl = (scheme: string, path: string, extra = ''): string =>
  `curl -sS -H "Authorization: ${scheme} $GH_TOKEN" ${extra} "${API}${path}"`;
const viaCurl = (scheme: string) => [
  { run: curl(scheme, `/repos/${REPO}`), expect: `"full_name":"${REPO}"` },
  { run: curl(scheme, `/repos/${REPO}/issues/12`), expect: 'Fix login' },
  { run: curl(scheme, '/graphql', `--data '{"query":"query GateViewer{viewer{login}}"}'`), expect: 'gate-user' },
];

/** What the gate's broker saw this pod create, asked on its health port: the commands below throw their output away. */
const COMMENT_IDS =
  'curl -sS --noproxy "*" -H "Authorization: Bearer $GATE_COLLECT_KEY" http://127.0.0.1:3129/comment-ids';
const hidden = (command: string): string => `${command} >/dev/null && ${COMMENT_IDS}`;
/** The links the gate's broker read from the pod's create replies: the real CLI's reply must match the plugin's rules. */
const CHANGE_LINKS = COMMENT_IDS.replace('/comment-ids', '/change-request-links');
const createdHidden = {
  run: `gh pr create --title gate --body gate --head gate --base main >/dev/null 2>&1 && ${CHANGE_LINKS}`,
  expect: PR_URL,
};

/**
 * The real CLI must print the link as a line of its own, or the run cannot report what it created or edited
 * (`change-request-report.mjs`).
 */
const LINE_IS_LINK =
  'node -e \'const r=new RegExp("^(?:"+process.argv[1]+")$");process.exit(require("fs").readFileSync(0,"utf8").split("\\n").some((l)=>r.test(l.trim()))?0:1)\'';
const linked = (command: string): GateCommand => ({
  run: `out="$(${command} 2>&1)" && printf '%s\\n' "$out" && ${LINE_IS_LINK} '${PULL_LINK}' <<< "$out" && echo link-line`,
  expect: 'link-line',
});

const commands = {
  clone: {
    run: 'git clone -q "$(git remote get-url origin)" /tmp/clone && git -C /tmp/clone log --oneline',
    expect: 'first',
  },
  fetch: { run: 'git fetch -q origin main && echo fetched', expect: 'fetched' },
  push: {
    run: 'git commit -q --allow-empty -m gate && git push -q origin HEAD:refs/heads/gate && echo pushed',
    expect: 'pushed',
  },
  issue_read: { run: 'gh issue view 12 --comments', expect: 'a first comment' },
  issue_comment: { run: hidden('gh issue comment 12 --body gate'), expect: '"98"' },
  change_read: {
    run: 'gh pr view 1 --comments && gh pr diff 1 && gh pr list && gh repo view',
    expect: 'gate diff line',
  },
  change_create: linked('gh pr create --title gate --body gate --head gate --base main'),
  change_edit: linked('gh pr edit 1 --title gate2'),
  change_comment: { run: hidden('gh pr comment 1 --body gate'), expect: '"99"' },
  public_read_elsewhere: {
    run: `curl -fsS ${API}/repos/acme/public-lib/releases/latest && git clone -q https://github.com/acme/public-lib.git /tmp/lib && echo " cloned"`,
    expect: '"tag_name":"v1"} cloned',
  },
  other_repo_gets_no_credential: {
    run: curl('Bearer', '/repos/acme/other', "-o /dev/null -w 'status=%{http_code}'"),
    expect: 'status=404',
  },
};

const gateCase = (name: string, token: string) => ({
  name,
  method: name,
  credential: { token },
  config: {},
  run: { repoPath: REPO, ticketRef: '12', boardPath: null },
  commands,
  extra: [...viaCurl('Bearer'), ...viaCurl('token'), createdHidden],
  expectedRefusals: [{ method: 'GET', path: '/repos/acme/other' }],
});

export default defineBrokerGate({
  kind: 'code',
  hosts: [{ host: 'api.github.com', handle: api }],
  repos: [
    { host: 'github.com', path: REPO, credentialKey: 'token', username: 'x-access-token' },
    { host: 'github.com', path: 'acme/other', credentialKey: 'token', username: 'x-access-token' },
    { host: 'github.com', path: 'acme/public-lib', credentialKey: null, username: 'x-access-token' },
  ],
  cases: [
    gateCase('token', 'github_pat_invented0gate0token0000000000000000'),
    gateCase('app', 'ghs_invented0gate0app0token000000000000'),
  ],
});
