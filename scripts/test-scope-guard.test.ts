import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// scripts/test-scope-guard.mjs is a PreToolUse hook: a test command an agent types must name the files and the cases.
const guard = resolve(__dirname, 'test-scope-guard.mjs');

const denied = (command: string): boolean => {
  const r = spawnSync('node', [guard], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
    encoding: 'utf8',
  });
  expect(r.status).toBe(0);
  return r.stdout.includes('"permissionDecision":"deny"');
};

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

  it('allows input it cannot read, and is registered for Bash', () => {
    expect(spawnSync('node', [guard], { input: 'nope', encoding: 'utf8' }).stdout).toBe('');
    const settings = readFileSync(resolve(__dirname, '..', '.claude', 'settings.json'), 'utf8');
    expect(settings).toContain('scripts/test-scope-guard.mjs');
  });
});
