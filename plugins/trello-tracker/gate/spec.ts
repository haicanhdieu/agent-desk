import { readFileSync } from 'node:fs';
import { defineBrokerGate, type GateRequest, type GateResponse } from '@agentdesk/plugin-sdk/testkit/broker-gate';

const fixture = (name: string): string => readFileSync(new URL(`../test/fixtures/${name}`, import.meta.url), 'utf8');

const BOARD = '5f1a2b3c4d5e6f7a8b9c0d1e';
const CARD = fixture('card.json');
/** A second card the same key and token would open: only the broker keeps the run away from it. */
const OTHER_CARD = JSON.stringify({ id: '5f1a2b3c4d5e6f7a8b9c0d99', idShort: 99, name: 'Another card' });
const ACTIONS = JSON.stringify([
  { id: '6021c0ffee0123456789abcd', type: 'commentCard', data: { text: 'first comment' } },
]);
const BOARD_BODY = JSON.stringify({ id: BOARD, name: 'Widgets' });
const CHECKLISTS = JSON.stringify([{ id: '5f1a2b3c4d5e6f7a8b9c0f01', name: 'Gate checklist', checkItems: [] }]);

const json = (body: string, status = 200): GateResponse => ({
  status,
  headers: { 'content-type': 'application/json' },
  body,
});

const READS: Record<string, string> = {
  '/1/cards/12': CARD,
  '/1/cards/12/actions': ACTIONS,
  '/1/cards/12/checklists': CHECKLISTS,
  '/1/cards/99': OTHER_CARD,
  [`/1/boards/${BOARD}`]: BOARD_BODY,
  [`/1/boards/${BOARD}/cards/12`]: CARD,
};

/** Trello reads the key and token from the query and answers 401 without both. */
function handle(req: GateRequest, secrets: Record<string, string>): GateResponse | null {
  const comment = req.method === 'POST' && req.path === '/1/cards/12/actions/comments';
  const read = req.method === 'GET' ? READS[req.path] : undefined;
  if (!comment && read === undefined) return null;
  if (req.query.key !== secrets.apiKey || req.query.token !== secrets.token) {
    return { status: 401, body: 'invalid key', verdict: 'missing' };
  }
  if (read !== undefined) return json(read);
  const text = new URLSearchParams(req.body).get('text') ?? '';
  return json(JSON.stringify({ id: '6021c0ffee0123456789abcf', type: 'commentCard', data: { text } }));
}

const AUTH = 'key=$TRELLO_API_KEY&token=$TRELLO_TOKEN';
const get = (path: string): string => `curl -sS "https://api.trello.com${path}?${AUTH}"`;

export default defineBrokerGate({
  kind: 'board',
  hosts: [{ host: 'api.trello.com', handle }],
  repos: [],
  cases: [
    {
      name: 'key',
      method: 'key',
      credential: {
        apiKey: 'invented0trello0key000000000000000',
        token: 'ATTAinvented0trello0token00000000000000000000000000000000000000000',
      },
      config: {},
      run: { repoPath: null, ticketRef: '12', boardPath: BOARD },
      commands: {
        ticket_read: { run: get('/1/cards/12'), expect: 'Fix login' },
        comments_read: { run: get('/1/cards/12/actions'), expect: 'first comment' },
        comment_post: {
          run: `curl -sS -X POST "https://api.trello.com/1/cards/12/actions/comments?${AUTH}" --data-urlencode "text=gate comment"`,
          expect: '"text":"gate comment"',
        },
        other_ticket_gets_no_credential: {
          run: `curl -sS -o /dev/null -w 'status=%{http_code}' "https://api.trello.com/1/cards/99?${AUTH}"`,
          expect: 'status=401',
        },
      },
      extra: [
        { run: get(`/1/boards/${BOARD}`), expect: 'Widgets' },
        { run: get(`/1/boards/${BOARD}/cards/12`), expect: 'Fix login' },
        { run: get('/1/cards/12/checklists'), expect: 'Gate checklist' },
      ],
      expectedRefusals: [{ method: 'GET', path: '/1/cards/99' }],
    },
  ],
});
