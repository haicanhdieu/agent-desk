import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// scripts/test-scope-guard.mjs is a PreToolUse hook: a test command an agent types must name the files and the cases.
const guard = resolve(__dirname, 'test-scope-guard.mjs');

// The hook reads the pod's signals from its own environment (the same ones scripts/detect-env.sh reads), so every run
// here starts without them: this suite also runs inside a runner pod.
const POD = { TEST_SCOPE_GUARD_POD: 'yes' };
const output = (command: string, env: Record<string, string> = {}): string => {
  const inherited = { ...process.env };
  for (const key of Object.keys(inherited)) if (key.startsWith('AGENTDESK_')) delete inherited[key];
  const r = spawnSync('node', [guard], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
    encoding: 'utf8',
    env: { ...inherited, TEST_SCOPE_GUARD_POD: 'no', ...env },
  });
  expect(r.status).toBe(0);
  return r.stdout;
};
const denied = (command: string, env: Record<string, string> = {}): boolean =>
  output(command, env).includes('"permissionDecision":"deny"');

describe('test-scope-guard.mjs', () => {
  it.each([
    'pnpm test',
    'pnpm test:unit',
    'pnpm test:scripts -t x',
    'pnpm --filter @agentdesk/web test',
    'pnpm --filter @agentdesk/web test:e2e:mock e2e/mock/a.spec.ts -g "x"',
    'pnpm run test:coverage',
    'npm test',
    'turbo run test --concurrency=2',
    'devbox run check',
    'devbox run test',
    'devbox run e2e-local',
    'devbox run -- pnpm test',
    'pnpm --filter @agentdesk/api exec vitest run',
    'pnpm --filter @agentdesk/api exec vitest run src/a.test.ts',
    'pnpm --filter @agentdesk/api exec vitest run -t "a case"',
    'pnpm --filter @agentdesk/web exec vitest run src/features -t "a case"',
    'npx vitest',
    'pnpm --filter @agentdesk/web exec playwright test e2e/mock/a.spec.ts',
    'pnpm --filter @agentdesk/web exec playwright test e2e/mock -g "x"',
    'pnpm --filter @agentdesk/web exec playwright test -g "x"',
    'pnpm --filter @agentdesk/web exec playwright test e2e/mock/a.spec.ts --grep-invert "x"',
    'cd apps/web && E2E_TARGET=mock pnpm exec playwright test e2e/mock/a.spec.ts 2>&1 | tail -5',
    'bash /r/.agent/skills/dev-build/scripts/pod-lock.sh pnpm --filter @agentdesk/api exec vitest run src/a.test.ts',
    'timeout 100 pnpm test > out.log 2>&1; echo $?',
    'bash -c "pnpm test"',
  ])('denies %s', (command) => {
    expect(denied(command)).toBe(true);
  });

  it.each([
    'pnpm --filter @agentdesk/api exec vitest run src/a.test.ts -t "a case"',
    'pnpm --filter @agentdesk/api exec vitest run src/a.test.ts --testNamePattern="a|b"',
    'pnpm exec vitest run --root scripts foo.test.ts -t "x$" 2>&1 | tail -20',
    'pnpm --filter @agentdesk/web exec playwright test e2e/mock/a.spec.ts -g "TC-1\\.1: runs$"',
    'pnpm --filter @agentdesk/web exec playwright test --list e2e/mock/a.spec.ts',
    'pnpm --filter @agentdesk/web exec playwright install chromium',
    'pnpm --filter @agentdesk/web exec vite build --mode mock',
    'bash .agent/skills/dev-build/scripts/verify.sh /co origin/main',
    'pnpm --filter @agentdesk/api typecheck && pnpm lint',
    'devbox run fix',
    'git commit -m "docs: never run pnpm test"',
    "cat <<'EOF' > n.md\nrun pnpm test\nEOF",
    'grep -rn "vitest run" scripts',
    'pnpm add -D vitest',
    'node_modules/.bin/vitest list --root scripts a.test.ts',
    'devbox run -- pnpm --filter @agentdesk/api typecheck',
  ])('allows %s', (command) => {
    expect(denied(command)).toBe(false);
  });

  it.each([
    'bash scripts/mem-guard.sh run auto pnpm --filter @agentdesk/api exec vitest run src/a.test.ts',
    'bash /r/scripts/mem-guard.sh run 900 pnpm test',
    'bash scripts/mem-guard.sh run auto pnpm --filter @agentdesk/web exec playwright test e2e/mock --workers=1',
  ])('denies an unfiltered run behind the memory guard: %s', (command) => {
    expect(denied(command)).toBe(true);
  });

  it.each([
    'bash scripts/mem-guard.sh run auto pnpm --filter @agentdesk/web exec playwright test e2e/mock/a.spec.ts -g "TC-1\\.1: runs$" --workers=1',
    'bash scripts/mem-guard.sh run auto pnpm --filter @agentdesk/api exec vitest run src/a.test.ts -t "a case" --pool=forks',
    'bash scripts/mem-guard.sh run auto pnpm --filter @agentdesk/web exec vite build --mode mock',
    'bash scripts/mem-guard.sh run auto bash scripts/runner-stack.sh up',
    'bash scripts/mem-guard.sh status',
  ])('allows a guarded command that names its cases: %s', (command) => {
    expect(denied(command)).toBe(false);
  });

  // In a runner pod one typecheck, lint or tsc can fill the pod's memory (the web tsc needs about 2 GiB), and builders
  // run at the same time: they go through the pod lock, which makes them take turns under the memory guard.
  describe('in a runner pod', () => {
    it.each([
      'pnpm typecheck',
      'pnpm --filter @agentdesk/web typecheck',
      'pnpm --filter @agentdesk/api typecheck && pnpm lint',
      'pnpm run lint',
      'pnpm --filter @agentdesk/web lint --fix',
      'pnpm --filter @agentdesk/web exec tsc --noEmit',
      'pnpm exec tsc -p scripts',
      'npx tsc --noEmit',
      'tsc -p apps/web',
      'node_modules/.bin/tsc -p scripts',
      'turbo run typecheck --concurrency=1',
      'turbo run lint',
      'cd apps/web && pnpm typecheck 2>&1 | tail -5',
      'bash -c "pnpm typecheck"',
      'timeout 600 pnpm --filter @agentdesk/core typecheck',
      'bash scripts/mem-guard.sh run auto pnpm --filter @agentdesk/web typecheck',
      'AGENTDESK_LOCK_HELD=1 pnpm typecheck',
    ])('denies %s', (command) => {
      expect(denied(command, POD)).toBe(true);
      expect(output(command, POD)).toContain('pod-lock.sh');
    });

    it.each([
      'bash /r/.agent/skills/dev-build/scripts/pod-lock.sh pnpm --filter @agentdesk/web typecheck',
      'bash .agent/skills/dev-build/scripts/pod-lock.sh pnpm exec tsc -p scripts',
      'bash .agent/skills/dev-review/scripts/pod-run.sh /co run pnpm --filter @agentdesk/api lint',
      'bash .agent/skills/dev-build/scripts/verify.sh /co origin/main',
      'pnpm exec tsc --version',
      'node scripts/fix-changed.mjs',
      'pnpm --filter @agentdesk/api exec vitest run src/a.test.ts -t "typecheck passes"',
      'git commit -m "chore: run pnpm typecheck"',
      'grep -n typecheck package.json',
    ])('allows %s', (command) => {
      expect(denied(command, POD)).toBe(false);
    });

    it('allows them when the shell already holds the pod lock', () => {
      expect(denied('pnpm --filter @agentdesk/web typecheck', { ...POD, AGENTDESK_LOCK_HELD: '1' })).toBe(false);
    });

    it('still denies an unfiltered test run under the lock', () => {
      const command = 'bash .agent/skills/dev-build/scripts/pod-lock.sh pnpm --filter @agentdesk/api exec vitest run';
      expect(denied(command, { ...POD, AGENTDESK_LOCK_HELD: '1' })).toBe(true);
      expect(output(command, POD)).toContain('Run only test cases');
    });

    it('sees the pod from the job environment, as detect-env.sh does', () => {
      for (const key of ['AGENTDESK_TOKEN_FILE', 'AGENTDESK_GIT_HOST', 'AGENTDESK_GIT_USERNAME', 'AGENTDESK_REPO_DIR'])
        expect(denied('pnpm typecheck', { [key]: 'x', TEST_SCOPE_GUARD_POD: '' }), key).toBe(true);
    });
  });

  it('outside a runner pod, typecheck, lint and tsc are not its business', () => {
    for (const command of ['pnpm typecheck', 'pnpm lint', 'pnpm exec tsc -p scripts', 'turbo run typecheck'])
      expect(denied(command)).toBe(false);
  });

  it('allows input it cannot read, and is registered for Bash', () => {
    expect(spawnSync('node', [guard], { input: 'nope', encoding: 'utf8' }).stdout).toBe('');
    const settings = readFileSync(resolve(__dirname, '..', '.claude', 'settings.json'), 'utf8');
    expect(settings).toContain('scripts/test-scope-guard.mjs');
  });
});
