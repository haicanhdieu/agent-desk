import { describe, expect, it } from 'vitest';
import { reportChangeRequests } from '../agents/change-request-report.mjs';
import { hiddenCommentMessage } from '../agents/comment-guard.mjs';

const LINK = 'https://hosty\\.test/[\\w./-]+/pull/\\d+';
const otherRepo = ['--repo', '-R', 'HOSTY_REPO'];
const RULES = JSON.stringify([
  { words: ['hosty', 'pr', 'create'], notWith: ['--web'], link: LINK, otherRepo },
  { words: ['hosty', 'pr', 'edit'], link: LINK, ref: `#?\\d+|${LINK}`, otherRepo },
]);
const URL_5 = 'https://hosty.test/acme/app/pull/5';

const report = (command: unknown, output: unknown = '', rules: string | undefined = RULES) => {
  const written: string[] = [];
  reportChangeRequests({
    toolInput: { command },
    toolResult: { stdout: output },
    env: { AGENTDESK_CHANGE_REQUEST_COMMANDS: rules },
    write: (line) => written.push(line),
  });
  return written;
};
const reported = (...values: string[]) => [
  `agentdesk: change-request ${Buffer.from(JSON.stringify(values), 'utf8').toString('base64')}`,
];

describe('change request report', () => {
  it('change request: the link in the output of a create is reported', () => {
    expect(report('hosty pr create --title x', `Creating...\n${URL_5}\n`)).toEqual(reported(URL_5));
  });

  it('change request: a link inside other text of the output is not reported', () => {
    const body = `{"body":"Follows ${URL_5}"}\nSee ${URL_5} for more.\n- ${URL_5}`;
    expect(report('hosty pr edit 12 && hosty pr view 40 --json body', body)).toEqual(reported('12'));
  });

  it('change request: a link alone on an indented line is reported', () => {
    expect(report('hosty pr create', `!5 title (branch)\r\n ${URL_5}\r\n`)).toEqual(reported(URL_5));
  });

  it('change request: a known edited ref takes no link from the output of another command', () => {
    const list = 'https://hosty.test/acme/app/pull/40';
    expect(report('hosty pr edit 5 --body x; hosty pr list --json url', list)).toEqual(reported('5'));
  });

  it('change request: a create takes no link when another command of the call can print one', () => {
    const listed = 'https://hosty.test/acme/app/pull/40';
    expect(report('hosty pr create --fill; hosty pr list --json url -q .[].url', `${URL_5}\n${listed}`)).toEqual([]);
    expect(report('hosty pr create --fill >/dev/null; hosty pr list --json url', listed)).toEqual([]);
  });

  it.each([
    'cd /workspace/app && hosty pr create --fill',
    'git push -q >/dev/null && hosty pr create --fill',
    'hosty pr create --body "$(cat <<\'BODY\'\ntext\nBODY\n)"',
  ])('change request: commands that print nothing to the caller leave the link: %s', (command) => {
    expect(report(command, URL_5)).toEqual(reported(URL_5));
  });

  it.each([
    'git push -u origin feat/x && hosty pr create --fill',
    'git add -A && git commit -m done && git -C /workspace/app push && hosty pr create --fill',
    'hosty pr create --fill 2>&1 | tail -1',
    'hosty pr edit --body-file body.md 2>&1 | head -n 5',
    'BODY=$(cat body.md); hosty pr create --body "$BODY"',
    'set -euo pipefail; export HOSTY_PAGER=cat; hosty pr create --fill | tee /tmp/out; rm -f body.md',
  ])('change request: a chained or piped call reports the link: %s', (command) => {
    expect(report(command, URL_5)).toEqual(reported(URL_5));
  });

  it.each([
    'hosty pr create --fill; hosty pr list --json url -q .[].url',
    'hosty pr create --fill && cat links.txt',
    'hosty pr create --fill; curl -s https://hosty.test/api | jq -r .url',
    'hosty pr create --fill; tail -n 1 links.txt',
    'hosty pr create --fill; git log -1 --format=%b',
    'hosty pr create --fill; export -p',
  ])('change request: no link when another command of the call could print one: %s', (command) => {
    expect(report(command, URL_5)).toEqual([]);
  });

  it('change request: two creates of one call report both links', () => {
    const other = 'https://hosty.test/acme/app/pull/6';
    expect(report('hosty pr create -B main && hosty pr create -B rel', `${URL_5}\n${other}`)).toEqual(
      reported(URL_5, other),
    );
  });

  it('change request: an edit with hidden output reports the number in the command', () => {
    expect(report('GH_TOKEN=x hosty pr edit 12 --body x >/dev/null')).toEqual(reported('12'));
    expect(report(`hosty pr edit ${URL_5} -b x &>/dev/null`)).toEqual(reported(URL_5));
  });

  it.each([
    'hosty pr edit 12 --repo other/x >/dev/null',
    'hosty pr edit 12 --repo=other/x >/dev/null',
    'hosty pr edit 12 -Rother/x >/dev/null',
    'HOSTY_REPO=other/x hosty pr edit 12 >/dev/null',
  ])('change request: an edit of another repository with hidden output reports nothing: %s', (command) => {
    expect(report(command)).toEqual([]);
  });

  it('change request: with another repository only the link counts', () => {
    expect(report('hosty pr edit 12 -R other/x', URL_5)).toEqual(reported(URL_5));
  });

  it('change request: only the word directly after the command is a ref', () => {
    expect(report('hosty pr edit --title 7 12 >/dev/null')).toEqual([]);
    expect(report('hosty pr edit my-branch >/dev/null')).toEqual([]);
  });

  it('change request: a view reports nothing', () => {
    expect(report('hosty pr view 12', URL_5)).toEqual([]);
  });

  it('change request: a flag that creates nothing reports nothing', () => {
    expect(report('hosty pr create --web', URL_5)).toEqual([]);
  });

  it('change request: the text of the output is never printed', () => {
    const lines = report('hosty pr create', `secret-token-1\n${URL_5}\nsecret-token-2`);
    expect(lines).toEqual(reported(URL_5));
  });

  it('change request: at most 5 distinct values of at most 500 characters', () => {
    const links = [1, 2, 3, 4, 5, 6].map((n) => `https://hosty.test/a/b/pull/${n}`);
    const long = `https://hosty.test/${'a'.repeat(500)}/pull/9`;
    expect(report('hosty pr create', [long, links[0], ...links].join('\n'))).toEqual(reported(...links.slice(0, 5)));
  });

  it.each([
    ['no rules', ''],
    ['unset rules', undefined],
    ['rules that are not JSON', '{'],
    ['a rule with a bad pattern', JSON.stringify([{ words: ['hosty', 'pr', 'create'], link: '(' }])],
  ])('change request: %s reports nothing and does not throw', (_name, rules) => {
    const written: string[] = [];
    reportChangeRequests({
      toolInput: { command: 'hosty pr create' },
      toolResult: URL_5,
      env: { AGENTDESK_CHANGE_REQUEST_COMMANDS: rules },
      write: (line) => written.push(line),
    });
    expect(written).toEqual([]);
  });
});

describe('created change request report', () => {
  const EXISTING = 'a pull request for branch .+ into branch .+ already exists';
  const rules = JSON.stringify([
    ...['create', 'new', 'revert'].map((verb) => ({
      words: ['hosty', 'pr', verb],
      notWith: ['--web'],
      link: LINK,
      creates: true,
      existing: EXISTING,
    })),
    { words: ['hosty', 'pr', 'edit'], link: LINK, ref: `#?\\d+|${LINK}` },
  ]);
  const created = (command: string, output: string, on = true): string[] => {
    const written: string[] = [];
    reportChangeRequests({
      toolInput: { command },
      toolResult: { stdout: output },
      env: { AGENTDESK_CHANGE_REQUEST_COMMANDS: rules, ...(on ? { AGENTDESK_CHANGE_REQUEST_CREATES: '1' } : {}) },
      write: (line) => written.push(line),
    });
    return written.filter((l) => l.startsWith('agentdesk: change-request-created '));
  };
  const line = (...links: string[]) => [
    `agentdesk: change-request-created ${Buffer.from(JSON.stringify(links), 'utf8').toString('base64')}`,
  ];

  it.each(['hosty pr create --fill', 'hosty pr new --fill', 'hosty pr revert 3'])(
    'created: %s reports the printed link',
    (command) => {
      expect(created(command, `Creating...\n${URL_5}\n`)).toEqual(line(URL_5));
    },
  );

  it('created: an edit is not a creation', () => {
    expect(created('hosty pr edit 5 --body x', URL_5)).toEqual([]);
    expect(created('hosty pr create --fill && hosty pr edit 6', URL_5)).toEqual([]);
  });

  it.each(['hosty pr create --fill', 'hosty pr create --fill 2>&1 || true'])(
    'created: "already exists" is not a creation: %s',
    (command) => {
      expect(created(command, `a pull request for branch "x" into branch "main" already exists:\n${URL_5}\n`)).toEqual(
        [],
      );
    },
  );

  it('created: nothing is reported in a run whose links are collected', () => {
    expect(created('hosty pr create --fill', URL_5, false)).toEqual([]);
  });
});

describe('the guard of a create whose link could not be read', () => {
  const env = {
    AGENTDESK_CHANGE_REQUEST_COMMANDS: JSON.stringify([
      { words: ['hosty', 'pr', 'create'], link: LINK, creates: true },
    ]),
    AGENTDESK_CHANGE_REQUEST_CREATES: '1',
  };
  const refusal = (command: string, e: NodeJS.ProcessEnv = env): string | null =>
    hiddenCommentMessage({ toolInput: { command }, env: e });

  it.each([
    'hosty pr create --fill >/dev/null',
    'URL=$(hosty pr create --fill)',
    'hosty pr create --fill > out.txt',
    'hosty pr create --fill; curl -s https://hosty.test/api',
  ])('refuses: %s', (command) => {
    expect(refusal(command)).toContain('Nothing was created');
  });

  it.each(['hosty pr create --fill', 'git push -q && hosty pr create --fill 2>/dev/null', 'hosty pr list >/dev/null'])(
    'allows: %s',
    (command) => {
      expect(refusal(command)).toBeNull();
    },
  );

  it('allows everything in a run whose links are collected', () => {
    expect(refusal('hosty pr create >/dev/null', { ...env, AGENTDESK_CHANGE_REQUEST_CREATES: undefined })).toBeNull();
  });
});
