import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// The local stack seeds admin@dev.local right after migrate (BR-28). The tests run copies of the real scripts in a
// temp root with stubbed pnpm, compose, pg_ctl, temporal and setsid, so nothing connects anywhere or writes .env into
// the checkout.
const repoScripts = resolve(__dirname);

let dir: string;
let root: string;
let bin: string;
let calls: string;

const stub = (name: string, body: string): void => {
  const file = join(bin, name);
  writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(file, 0o755);
};

const pnpmStub = (failing?: string): string =>
  `echo "$*" >> "${calls}"\n${failing ? `case "$*" in *${failing}*) exit 1;; esac\n` : ''}exit 0`;

/**
 * Returns once the script and everything it left in the background have ended. `runner-stack.sh up` starts the api and
 * the worker and does not wait for them; their stubs still write into the temp folder while a test ends and removes it.
 * They all inherit the fourth pipe, and spawnSync returns only when the last holder has closed it.
 */
const run = (script: string, args: string[], env: Record<string, string>) =>
  spawnSync('bash', [join(root, 'scripts', script), ...args], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: join(dir, 'home'), ...env },
  });

const lines = (): string[] => readFileSync(calls, 'utf8').trim().split('\n');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'seed-dev-admin-'));
  root = join(dir, 'root');
  bin = join(dir, 'bin');
  calls = join(dir, 'calls.log');
  for (const d of [join(root, 'scripts'), join(root, 'apps', 'web'), bin, join(dir, 'home')]) {
    mkdirSync(d, { recursive: true });
  }
  for (const f of ['dev.sh', 'runner-stack.sh', 'runner-env.sh'])
    copyFileSync(join(repoScripts, f), join(root, 'scripts', f));
  writeFileSync(join(root, '.env'), '');
  writeFileSync(join(root, '.env.example'), '');
  writeFileSync(join(root, 'apps', 'web', 'package.json'), '{"scripts":{}}');
  writeFileSync(calls, '');
  stub('compose-stub', 'exit 0');
  stub('node', `exec ${process.execPath} "$@"`);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('dev.sh up', () => {
  it('migrates, then seeds the dev admin, then starts turbo', () => {
    stub('pnpm', pnpmStub());
    const r = run('dev.sh', ['up'], { COMPOSE: join(bin, 'compose-stub'), DEV_WEB: '0' });
    expect(r.status).toBe(0);
    const l = lines();
    expect(l[0]).toBe('--filter @agentdesk/api migrate');
    expect(l[1]).toBe('--filter @agentdesk/api seed:dev-admin');
    expect(l[2]).toMatch(/^exec turbo run dev/);
  });

  it('stops when the seed fails and does not start turbo', () => {
    stub('pnpm', pnpmStub('seed:dev-admin'));
    const r = run('dev.sh', ['up'], { COMPOSE: join(bin, 'compose-stub'), DEV_WEB: '0' });
    expect(r.status).not.toBe(0);
    expect(lines().some((x) => x.includes('turbo'))).toBe(false);
  });
});

describe('runner-stack.sh up', () => {
  const stackEnv = (): Record<string, string> => {
    const pgbin = join(dir, 'pgbin');
    mkdirSync(pgbin);
    for (const n of ['pg_ctl', 'initdb']) {
      const f = join(pgbin, n);
      writeFileSync(f, '#!/usr/bin/env bash\nexit 0\n');
      chmodSync(f, 0o755);
    }
    const stack = join(dir, 'stack');
    mkdirSync(join(stack, 'pgdata'), { recursive: true });
    writeFileSync(join(stack, 'pgdata', 'PG_VERSION'), '16');
    stub('temporal', 'exit 0');
    stub('setsid', 'exec "$@"');
    return {
      RUNNER_STACK_APPS: '0',
      // As .env.example sets it; the temp root's .env is empty.
      RUN_CREDENTIAL_BROKER: 'on',
      TEST_PG_BIN_DIR: pgbin,
      RUNNER_STACK_DIR: stack,
      // Keeps runner-env.sh from replacing the stubs with a real toolchain installed under the pod's $HOME.
      RUNNER_TOOLS_DIR: join(dir, 'no-tools'),
    };
  };

  it('seeds the dev admin right after migrate, also for a services-only start', () => {
    stub('pnpm', pnpmStub());
    const r = run('runner-stack.sh', ['up'], stackEnv());
    expect(r.status).toBe(0);
    expect(lines()).toEqual(['--filter @agentdesk/api migrate', '--filter @agentdesk/api seed:dev-admin']);
  });

  it('starts the api and worker without the pod BOT_NAME', () => {
    const seen = (app: string): string => join(dir, `bot-name-${app}`);
    stub(
      'pnpm',
      [
        'case "$*" in',
        `*"@agentdesk/api exec tsx --env-file-if-exists=../../.env src/main.ts"*) echo "\${BOT_NAME-unset}" > "${seen('api')}";;`,
        `*"@agentdesk/worker exec tsx --env-file-if-exists=../../.env src/main.ts"*) echo "\${BOT_NAME-unset}" > "${seen('worker')}";;`,
        'esac',
        'exit 0',
      ].join('\n'),
    );
    // api_ready only succeeds once both launched processes have recorded what they saw.
    stub('curl', `[ -f "${seen('api')}" ] && [ -f "${seen('worker')}" ]`);
    const r = run('runner-stack.sh', ['up'], { ...stackEnv(), RUNNER_STACK_APPS: '1', BOT_NAME: 'agent-desk-qa[bot]' });
    expect(r.status).toBe(0);
    expect(readFileSync(seen('api'), 'utf8').trim()).toBe('unset');
    expect(readFileSync(seen('worker'), 'utf8').trim()).toBe('unset');
  });

  describe('the credential broker', () => {
    const order = (): string => join(dir, 'order.log');
    const brokerStubs = (): void => {
      stub(
        'pnpm',
        [
          `echo "$*" >> "${calls}"`,
          'case "$*" in',
          `*"@agentdesk/worker broker"*) echo "broker-start BOT_NAME=\${BOT_NAME-unset}" >> "${order()}";;`,
          'esac',
          'exit 0',
        ].join('\n'),
      );
      // Logs each probe; the api is ready at once, the broker health check only once the broker process was launched.
      stub(
        'curl',
        [
          'for a in "$@"; do url="$a"; done',
          'case "$url" in',
          `*:3129/healthz) grep -q '^broker-start' "${order()}" && echo "curl $url" >> "${order()}";;`,
          `*) echo "curl $url" >> "${order()}";;`,
          'esac',
        ].join('\n'),
      );
    };

    it('starts the broker after the api is ready, without the pod BOT_NAME, and waits for its health check', () => {
      brokerStubs();
      const r = run('runner-stack.sh', ['up'], {
        ...stackEnv(),
        RUNNER_STACK_APPS: '1',
        BOT_NAME: 'agent-desk-qa[bot]',
      });
      expect(r.status).toBe(0);
      const seen = readFileSync(order(), 'utf8').trim().split('\n');
      const ready = seen.findIndex((l) => l.endsWith('/readyz'));
      const start = seen.indexOf('broker-start BOT_NAME=unset');
      expect(ready).toBeGreaterThanOrEqual(0);
      expect(start).toBeGreaterThan(ready);
      expect(seen.some((l, i) => i > start && l === 'curl http://127.0.0.1:3129/healthz')).toBe(true);
    });

    it('does not start or wait for the broker when RUN_CREDENTIAL_BROKER is off in the environment', () => {
      brokerStubs();
      const r = run('runner-stack.sh', ['up'], {
        ...stackEnv(),
        RUNNER_STACK_APPS: '1',
        RUN_CREDENTIAL_BROKER: 'off',
        BROKER_WAIT_SECONDS: '1',
      });
      expect(r.status).toBe(0);
      expect(lines().some((l) => l.includes('worker broker'))).toBe(false);
      expect(readFileSync(order(), 'utf8')).not.toContain('broker-start');
    });

    it('starts the broker when only .env says on, and not when .env says off', () => {
      brokerStubs();
      const { RUN_CREDENTIAL_BROKER: _on, ...env } = stackEnv();
      writeFileSync(join(root, '.env'), 'RUN_CREDENTIAL_BROKER=on\n');
      expect(run('runner-stack.sh', ['up'], { ...env, RUNNER_STACK_APPS: '1' }).status).toBe(0);
      expect(readFileSync(order(), 'utf8')).toContain('broker-start');
      rmSync(order());
      writeFileSync(join(root, '.env'), 'RUN_CREDENTIAL_BROKER=off\n');
      expect(run('runner-stack.sh', ['up'], { ...env, RUNNER_STACK_APPS: '1' }).status).toBe(0);
      expect(readFileSync(order(), 'utf8')).not.toContain('broker-start');
    });

    it('does not start the broker for a services-only start', () => {
      brokerStubs();
      const r = run('runner-stack.sh', ['up'], stackEnv());
      expect(r.status).toBe(0);
      expect(lines().some((l) => l.includes('broker'))).toBe(false);
    });

    it('fails when the broker never becomes healthy', () => {
      stub('pnpm', pnpmStub());
      stub('curl', 'for a in "$@"; do url="$a"; done\ncase "$url" in *:3129/healthz) exit 22;; *) exit 0;; esac');
      const r = run('runner-stack.sh', ['up'], { ...stackEnv(), RUNNER_STACK_APPS: '1', BROKER_WAIT_SECONDS: '1' });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('broker not ready');
    });

    it('lists the broker in status and stops it on down', () => {
      brokerStubs();
      const env = { ...stackEnv(), RUNNER_STACK_APPS: '1' };
      expect(run('runner-stack.sh', ['up'], env).status).toBe(0);
      const st = run('runner-stack.sh', ['status'], env);
      expect(st.stdout).toMatch(/^broker: (up|down)/m);
      const down = run('runner-stack.sh', ['down'], env);
      expect(down.stdout).toContain('broker: stopped');
    });
  });

  it('fails with a clear message when the seed fails', () => {
    stub('pnpm', pnpmStub('seed:dev-admin'));
    const r = run('runner-stack.sh', ['up'], stackEnv());
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('seed-dev-admin failed');
  });
});
