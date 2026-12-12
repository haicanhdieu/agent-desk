import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = resolve(__dirname, '..', '.agent', 'skills', 'dev-plan', 'scripts', 'next-stories.mjs');
const SRC = 'apps/web/src';
const NEXT = 'apps/web/design/next-stories/demo';

const PRODUCT: Record<string, string> = {
  'ds/index.ts': "export { Badge } from './Badge';\nexport { Button } from './Button';\n",
  'ds/Badge.tsx': 'export function Badge() {\n  return <i />;\n}\n',
  'ds/Button.tsx':
    "import css from './Button.module.css';\nexport function Button() {\n  return <b className={css.b} />;\n}\n",
  'ds/Button.module.css': '.b {\n  color: var(--text);\n}\n',
  'components/Row.tsx':
    "import { Button } from '@/ds';\nimport { label } from './label';\nexport function Row() {\n  return (\n    <p>\n      {label}\n      <Button />\n    </p>\n  );\n}\n",
  'components/label.ts': "export const label = 'row';\n",
  'components/Chip.tsx': "import { Badge } from '@/ds';\nexport const Chip = () => <Badge />;\n",
  'screens/List.tsx':
    "import { Chip } from '../components/Chip';\nimport { Row } from '../components/Row';\nexport const List = () => (\n  <>\n    <Row />\n    <Chip />\n  </>\n);\n",
  'screens/list.stories.tsx':
    "import { List } from './List';\nexport default { title: 'Screens/List', component: List };\nexport const Filled = {};\n",
  'screens/storyIds.ts': 'export const screenStories = {} as const satisfies Record<string, unknown>;\n',
};

let repo: string;

const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
const put = (path: string, text: string) => {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
};
const read = (path: string) => readFileSync(join(repo, path), 'utf8');
const has = (path: string) => existsSync(join(repo, path));
const edit = (path: string, from: string, to: string) => {
  expect(read(path)).toContain(from);
  put(path, read(path).replace(from, to));
};
const run = (...args: string[]) => {
  const r = spawnSync('node', [script, ...args], { cwd: repo, encoding: 'utf8' });
  return { status: r.status, out: r.stdout + r.stderr };
};
const ok = (...args: string[]) => {
  const r = run(...args);
  expect(r.status, r.out).toBe(0);
  return r.out;
};
const commit = (message: string) => {
  git('add', '-A');
  git('commit', '-qm', message);
};
const manifest = () => JSON.parse(read(`${NEXT}/manifest.json`)) as { files: { op: string; product: string }[] };
const start = () => {
  ok('init', 'demo', '--spec', 'docs/spec.md');
  ok('chain', 'demo', `${SRC}/screens/list.stories.tsx`, `${SRC}/ds/Button.tsx`);
};

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'next-stories-'));
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  git('config', 'commit.gpgsign', 'false');
  for (const [path, text] of Object.entries(PRODUCT)) put(`${SRC}/${path}`, text);
  commit('product');
});
afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

describe('next-stories.mjs chain', () => {
  it('clones only what lies between the story and the changed file, with sibling CSS', () => {
    start();
    expect(manifest().files.map((f) => f.product.replace(`${SRC}/`, ''))).toEqual([
      'components/Row.tsx',
      'ds/Button.module.css',
      'ds/Button.tsx',
      'ds/index.ts',
      'screens/List.tsx',
      'screens/list.stories.tsx',
    ]);
  });

  it('points imports at clones where one exists and at the product otherwise, and prefixes titles', () => {
    start();
    expect(read(`${NEXT}/src/components/Row.tsx`)).toContain("from '../ds'");
    expect(read(`${NEXT}/src/components/Row.tsx`)).toContain("from '@/components/label'");
    expect(read(`${NEXT}/src/ds/index.ts`)).toContain("from '@/ds/Badge'");
    expect(read(`${NEXT}/src/ds/index.ts`)).toContain("from './Button'");
    expect(read(`${NEXT}/src/screens/List.tsx`)).toContain("from '@/components/Chip'");
    expect(read(`${NEXT}/src/screens/list.stories.tsx`)).toContain("title: 'Next/demo/Screens/List'");
    expect(read(`${SRC}/components/Row.tsx`)).toBe(PRODUCT['components/Row.tsx']);
  });

  it('fails when the story does not reach the file', () => {
    ok('init', 'demo', '--spec', 'docs/spec.md');
    const r = run('chain', 'demo', `${SRC}/screens/list.stories.tsx`, `${SRC}/screens/storyIds.ts`);
    expect(r.status).toBe(2);
  });
});

describe('next-stories.mjs verify', () => {
  it('passes on an untouched baseline and fails on a clone that was edited', () => {
    start();
    ok('verify', 'demo', '--baseline', '--static');
    edit(`${NEXT}/src/components/Row.tsx`, '{label}', 'other');
    const r = run('verify', 'demo', '--baseline', '--static');
    expect(r.status).toBe(3);
    expect(r.out).toContain(`MISMATCH=${SRC}/components/Row.tsx`);
  });

  it('refuses a file in the folder that was never registered', () => {
    start();
    put(`${NEXT}/src/components/Stray.tsx`, 'export const Stray = null;\n');
    expect(run('verify', 'demo', '--static').status).toBe(3);
  });
});

describe('next-stories.mjs promote', () => {
  const design = () => {
    start();
    edit(`${NEXT}/src/components/Row.tsx`, '{label}', '<em>{label}</em>');
    ok('add', 'demo', `${SRC}/components/Tip.tsx`);
    put(
      `${NEXT}/src/components/Tip.tsx`,
      "import { label } from './label';\nexport const Tip = () => <s>{label}</s>;\n",
    );
    edit(
      `${NEXT}/src/components/Row.tsx`,
      "import { label } from '@/components/label';\n",
      "import { label } from '@/components/label';\nimport { Tip } from './Tip';\n",
    );
    edit(
      `${NEXT}/src/screens/list.stories.tsx`,
      'export const Filled = {};\n',
      'export const Filled = {};\nexport const Tipped = {};\n',
    );
    ok('verify', 'demo', '--static');
    commit('next');
  };

  it('writes the next version into the product, registers new screen stories and removes the folder', () => {
    design();
    expect(ok('promote', 'demo')).toContain('PROMOTED=7');
    expect(read(`${SRC}/components/Row.tsx`)).toBe(
      PRODUCT['components/Row.tsx']!.replace('{label}', '<em>{label}</em>').replace(
        "from './label';\n",
        "from './label';\nimport { Tip } from './Tip';\n",
      ),
    );
    expect(read(`${SRC}/components/Tip.tsx`)).toContain("from './label'");
    expect(read(`${SRC}/ds/index.ts`)).toBe(PRODUCT['ds/index.ts']);
    expect(read(`${SRC}/screens/list.stories.tsx`)).toContain("title: 'Screens/List'");
    expect(read(`${SRC}/screens/storyIds.ts`)).toContain(
      "'list.Tipped': { title: 'Screens/List', exportName: 'Tipped' },",
    );
    expect(has(NEXT)).toBe(false);
  });

  it('merges a product change made after planning', () => {
    design();
    edit(`${SRC}/components/Row.tsx`, '<Button />', '<Button />\n      <hr />');
    commit('main moved');
    expect(ok('status', 'demo')).toContain(`${SRC}/components/Row.tsx product-moved: yes`);
    ok('promote', 'demo');
    expect(read(`${SRC}/components/Row.tsx`)).toContain('<em>{label}</em>');
    expect(read(`${SRC}/components/Row.tsx`)).toContain('<hr />');
  });

  it('stops on a conflict, keeps the folder, and finishes once it is resolved', () => {
    design();
    edit(`${SRC}/components/Row.tsx`, '{label}', '<u>{label}</u>');
    commit('main moved');
    const r = run('promote', 'demo');
    expect(r.status).toBe(3);
    expect(r.out).toContain(`CONFLICT=${SRC}/components/Row.tsx`);
    expect(has(NEXT)).toBe(true);
    expect(run('promote', 'demo').status).toBe(2);
    expect(run('promote', 'demo', '--finish').status).toBe(3);
    put(`${SRC}/components/Row.tsx`, PRODUCT['components/Row.tsx']!);
    ok('promote', 'demo', '--finish');
    expect(has(NEXT)).toBe(false);
  });

  it('deletes a removed file and never overwrites one that appeared on main', () => {
    start();
    ok('remove', 'demo', `${SRC}/ds/Button.module.css`);
    ok('add', 'demo', `${SRC}/components/Tip.tsx`);
    put(`${NEXT}/src/components/Tip.tsx`, 'export const Tip = 1;\n');
    put(`${SRC}/components/Tip.tsx`, 'export const Tip = 2;\n');
    commit('both added Tip');
    const r = run('promote', 'demo');
    expect(r.status).toBe(3);
    expect(r.out).toContain(`CONFLICT=${SRC}/components/Tip.tsx`);
    expect(read(`${SRC}/components/Tip.tsx`)).toContain('Tip = 2');
    expect(has(`${SRC}/ds/Button.module.css`)).toBe(false);
  });
});

describe('next-stories.mjs files', () => {
  it('prints the plan Files lines for the promote task', () => {
    start();
    ok('add', 'demo', `${SRC}/components/Tip.tsx`);
    put(`${NEXT}/src/components/Tip.tsx`, 'export const Tip = 1;\n');
    const out = ok('files', 'demo');
    expect(out).toContain(`- Modify: \`${SRC}/components/Row.tsx\``);
    expect(out).toContain(`- Create: \`${SRC}/components/Tip.tsx\``);
    expect(out).toContain(`- Delete: \`${NEXT}/\``);
  });
});
