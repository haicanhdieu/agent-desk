import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

// scripts/test-scope-guard.mjs is a PreToolUse hook: a test command an agent types must name the files and the cases.
const guard = resolve(__dirname, 'test-scope-guard.mjs');

/** The hook's deny reason for a command, or '' when it allows it. No cgroup limit unless the test gives one. */
const reason = (command: string, env: Record<string, string> = {}): string => {
  const inherited = { ...process.env };
  delete inherited['MEM_GUARD_LIMIT_MB'];
  const r = spawnSync('node', [guard], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
    encoding: 'utf8',
    env: { ...inherited, MEM_GUARD_CGROUP_DIR: join(tmpdir(), 'test-scope-guard-no-cgroup'), ...env },
  });
  expect(r.status).toBe(0);
  if (!r.stdout) return '';
  const out = z
    .object({ hookSpecificOutput: z.object({ permissionDecision: z.string(), permissionDecisionReason: z.string() }) })
    .parse(JSON.parse(r.stdout));
  expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
  return out.hookSpecificOutput.permissionDecisionReason;
};
const denied = (command: string, env: Record<string, string> = {}): boolean => reason(command, env) !== '';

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
    'bash /r/.agent/skills/shared-scripts/pod-lock.sh pnpm --filter @agentdesk/api exec vitest run src/a.test.ts',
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

  it('allows input it cannot read, and is registered for Bash', () => {
    expect(spawnSync('node', [guard], { input: 'nope', encoding: 'utf8' }).stdout).toBe('');
    const settings = readFileSync(resolve(__dirname, '..', '.claude', 'settings.json'), 'utf8');
    expect(settings).toContain('scripts/test-scope-guard.mjs');
  });
});

describe('test-scope-guard.mjs in a pod under 8 GiB', () => {
  const small = { MEM_GUARD_LIMIT_MB: '4096' };

  it.each([
    'pnpm typecheck',
    'pnpm run typecheck',
    'pnpm --filter @agentdesk/api typecheck',
    'pnpm --filter @agentdesk/api typecheck && pnpm lint',
    'pnpm -r typecheck',
    'cd apps/web && pnpm exec tsc --noEmit 2>&1 | tail -5',
    'npx tsc -p scripts',
    'tsc --noEmit',
    'node node_modules/typescript/bin/tsc -p .',
    'turbo run typecheck --concurrency=1',
    'devbox run -- pnpm --filter @agentdesk/api typecheck',
    'bash .agent/skills/shared-scripts/pod-lock.sh pnpm typecheck',
    'bash -c "pnpm typecheck"',
  ])('denies a bare typecheck: %s', (command) => {
    const why = reason(command, small);
    expect(why).toContain('.agent/skills/shared-scripts/mem-guard.sh run --label typecheck');
  });

  it.each([
    'bash .agent/skills/shared-scripts/mem-guard.sh run --label typecheck -- pnpm typecheck',
    '.agent/skills/shared-scripts/mem-guard.sh run --label typecheck --headroom 2200 -- pnpm --filter @agentdesk/web typecheck',
    'bash .agent/skills/shared-scripts/pod-lock.sh bash .agent/skills/shared-scripts/mem-guard.sh run --label tc -- pnpm exec tsc -p .',
    'bash -c "bash .agent/skills/shared-scripts/mem-guard.sh run -- tsc --noEmit"',
    'tsc --version',
    'pnpm exec tsc --help',
    'git commit -m "fix: pnpm typecheck"',
    'bash .agent/skills/dev-build/scripts/verify.sh /co origin/main',
    'pnpm lint',
  ])('allows %s', (command) => {
    expect(denied(command, small)).toBe(false);
  });

  it('still denies a whole test suite run through the memory guard, with the test rule', () => {
    const why = reason('bash .agent/skills/shared-scripts/mem-guard.sh run --label t -- pnpm test');
    expect(why).toContain('Run only test cases');
    expect(
      reason('bash .agent/skills/shared-scripts/mem-guard.sh run -- pnpm typecheck && pnpm test', small),
    ).toContain('Run only test cases');
  });

  it('allows a bare typecheck with no cgroup limit, at 8 GiB and above, and with no limit ("max")', () => {
    expect(denied('pnpm typecheck')).toBe(false);
    expect(denied('pnpm typecheck', { MEM_GUARD_LIMIT_MB: '8192' })).toBe(false);
    const cg = mkdtempSync(join(tmpdir(), 'scope-cg-'));
    try {
      writeFileSync(join(cg, 'memory.max'), 'max\n');
      expect(denied('pnpm typecheck', { MEM_GUARD_CGROUP_DIR: cg })).toBe(false);
    } finally {
      rmSync(cg, { recursive: true, force: true });
    }
  });

  it('reads the limit from the cgroup (v2, then v1)', () => {
    const cg = mkdtempSync(join(tmpdir(), 'scope-cg-'));
    try {
      writeFileSync(join(cg, 'memory.max'), `${4096 * 1048576}\n`);
      expect(denied('pnpm typecheck', { MEM_GUARD_CGROUP_DIR: cg })).toBe(true);
      rmSync(join(cg, 'memory.max'));
      const v1 = join(cg, 'memory');
      mkdirSync(v1);
      writeFileSync(join(v1, 'memory.limit_in_bytes'), '9223372036854771712\n');
      expect(denied('pnpm typecheck', { MEM_GUARD_CGROUP_DIR: cg })).toBe(false);
      writeFileSync(join(v1, 'memory.limit_in_bytes'), `${2048 * 1048576}\n`);
      expect(denied('pnpm typecheck', { MEM_GUARD_CGROUP_DIR: cg })).toBe(true);
    } finally {
      rmSync(cg, { recursive: true, force: true });
    }
  });
});
