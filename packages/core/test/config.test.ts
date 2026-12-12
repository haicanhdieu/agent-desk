import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findWorkspaceRoot, parseConfig, parsePluginConfig, poolFromConfig } from '../src/config';

const base = {
  PUBLIC_ORIGIN: 'http://localhost:5173',
  DATABASE_APP_URL: 'x',
  DATABASE_OWNER_URL: 'x',
  DATABASE_ADMIN_URL: 'x',
  TEMPORAL_ADDRESS: 'x',
  TEMPORAL_NAMESPACE: 'default',
  BETTER_AUTH_SECRET: 'x'.repeat(32),
  RUNNER_IMAGE: 'r',
};

describe('plugin and setup config', () => {
  it('defaults', () => {
    const c = parseConfig(base);
    expect(c.RUN_PLUGIN_MARKETPLACES).toEqual({
      'claude-plugins-official': 'anthropics/claude-plugins-official',
      'anthropic-plugin-directory': 'builtin',
    });
    expect(c.RUN_SETUP_TIMEOUT_SECONDS).toBe(600);
    expect(c.RUN_VOLUME_STORAGE_CLASS).toBeUndefined();
    expect(c.RUN_KEPT_DONE_SESSIONS_PER_PROJECT).toBe(10);
    expect(c.RUN_IDLE_END_SECONDS).toBe(1800);
    expect(c.RUN_ENDING_DEADLINE_SECONDS).toBe(90);
  });

  it('the run pod defaults to 2 GiB (QA runs 2 GiB pods; the runner caps in scripts/runner-env.sh are sized for it)', () => {
    const c = parseConfig(base);
    expect(c.RUN_POD_MEMORY_REQUEST).toBe('1Gi');
    expect(c.RUN_POD_MEMORY_LIMIT).toBe('2Gi');
  });
  it('RUN_ENDING_DEADLINE_SECONDS is a test seam: blank is the default, below 1 is refused', () => {
    expect(parseConfig({ ...base, RUN_ENDING_DEADLINE_SECONDS: '5' }).RUN_ENDING_DEADLINE_SECONDS).toBe(5);
    expect(parseConfig({ ...base, RUN_ENDING_DEADLINE_SECONDS: '' }).RUN_ENDING_DEADLINE_SECONDS).toBe(90);
    expect(() => parseConfig({ ...base, RUN_ENDING_DEADLINE_SECONDS: '0' })).toThrow('RUN_ENDING_DEADLINE_SECONDS');
  });
  it('RUN_RECONNECT_WINDOW_SECONDS: default 1800, blank is the default, below 1 is refused', () => {
    expect(parseConfig(base).RUN_RECONNECT_WINDOW_SECONDS).toBe(1800);
    expect(parseConfig({ ...base, RUN_RECONNECT_WINDOW_SECONDS: '5' }).RUN_RECONNECT_WINDOW_SECONDS).toBe(5);
    expect(parseConfig({ ...base, RUN_RECONNECT_WINDOW_SECONDS: '' }).RUN_RECONNECT_WINDOW_SECONDS).toBe(1800);
    expect(() => parseConfig({ ...base, RUN_RECONNECT_WINDOW_SECONDS: '0' })).toThrow('RUN_RECONNECT_WINDOW_SECONDS');
  });
  it('the terminal lease settings are test seams: blank is the default, below the minimum is refused', () => {
    const c = parseConfig(base);
    expect(c.RUN_LEASE_TTL_SECONDS).toBe(300);
    expect(c.TERMINAL_LEASE_INTERVAL_MS).toBe(120_000);
    expect(parseConfig({ ...base, RUN_LEASE_TTL_SECONDS: '5', TERMINAL_LEASE_INTERVAL_MS: '50' })).toMatchObject({
      RUN_LEASE_TTL_SECONDS: 5,
      TERMINAL_LEASE_INTERVAL_MS: 50,
    });
    expect(parseConfig({ ...base, RUN_LEASE_TTL_SECONDS: '', TERMINAL_LEASE_INTERVAL_MS: '' })).toMatchObject({
      RUN_LEASE_TTL_SECONDS: 300,
      TERMINAL_LEASE_INTERVAL_MS: 120_000,
    });
    expect(() => parseConfig({ ...base, RUN_LEASE_TTL_SECONDS: '0' })).toThrow('RUN_LEASE_TTL_SECONDS');
    expect(() => parseConfig({ ...base, TERMINAL_LEASE_INTERVAL_MS: '1' })).toThrow('TERMINAL_LEASE_INTERVAL_MS');
  });
  it('TERMINAL_LEASE_INTERVAL_MS is capped at what a timer can hold (2^31-1 ms)', () => {
    expect(
      parseConfig({ ...base, TERMINAL_LEASE_INTERVAL_MS: '2147483647', RUN_LEASE_TTL_SECONDS: '9999999' }),
    ).toMatchObject({
      TERMINAL_LEASE_INTERVAL_MS: 2147483647,
    });
    expect(() => parseConfig({ ...base, TERMINAL_LEASE_INTERVAL_MS: '2147483648' })).toThrow(
      'TERMINAL_LEASE_INTERVAL_MS',
    );
  });
  it('the lease interval must leave room for a missed tick: at most half of RUN_LEASE_TTL_SECONDS', () => {
    expect(
      parseConfig({ ...base, RUN_LEASE_TTL_SECONDS: '10', TERMINAL_LEASE_INTERVAL_MS: '5000' })
        .TERMINAL_LEASE_INTERVAL_MS,
    ).toBe(5000);
    expect(() => parseConfig({ ...base, RUN_LEASE_TTL_SECONDS: '10', TERMINAL_LEASE_INTERVAL_MS: '5001' })).toThrow(
      'TERMINAL_LEASE_INTERVAL_MS',
    );
    // The default interval (120 s) does not fit a short lease time set alone.
    expect(() => parseConfig({ ...base, RUN_LEASE_TTL_SECONDS: '60' })).toThrow('TERMINAL_LEASE_INTERVAL_MS');
  });
  it('PROJECT_ENV_MAX_ENTRIES defaults to 500, takes a set value, and blank is the default', () => {
    expect(parseConfig(base).PROJECT_ENV_MAX_ENTRIES).toBe(500);
    expect(parseConfig({ ...base, PROJECT_ENV_MAX_ENTRIES: '20' }).PROJECT_ENV_MAX_ENTRIES).toBe(20);
    expect(parseConfig({ ...base, PROJECT_ENV_MAX_ENTRIES: '' }).PROJECT_ENV_MAX_ENTRIES).toBe(500);
  });
  it.each(['0', '-1', '1.5', 'abc'])('PROJECT_ENV_MAX_ENTRIES %j is refused', (v) => {
    expect(() => parseConfig({ ...base, PROJECT_ENV_MAX_ENTRIES: v })).toThrow('PROJECT_ENV_MAX_ENTRIES');
  });
  it('HOST defaults to all interfaces, can be narrowed, and blank falls back to the default', () => {
    expect(parseConfig(base).HOST).toBe('0.0.0.0');
    expect(parseConfig({ ...base, HOST: '127.0.0.1' }).HOST).toBe('127.0.0.1');
    expect(parseConfig({ ...base, HOST: '' }).HOST).toBe('0.0.0.0');
  });
  it('RUN_IDLE_END_SECONDS is a test seam: blank is the default, below 1 is refused', () => {
    expect(parseConfig({ ...base, RUN_IDLE_END_SECONDS: '5' }).RUN_IDLE_END_SECONDS).toBe(5);
    expect(parseConfig({ ...base, RUN_IDLE_END_SECONDS: '' }).RUN_IDLE_END_SECONDS).toBe(1800);
    expect(() => parseConfig({ ...base, RUN_IDLE_END_SECONDS: '0' })).toThrow('RUN_IDLE_END_SECONDS');
  });
  it('parses volume settings; blank storage class is unset, zero kept sessions is allowed', () => {
    expect(parseConfig({ ...base, RUN_VOLUME_STORAGE_CLASS: 'agentdesk-run-volumes' }).RUN_VOLUME_STORAGE_CLASS).toBe(
      'agentdesk-run-volumes',
    );
    expect(parseConfig({ ...base, RUN_VOLUME_STORAGE_CLASS: '' }).RUN_VOLUME_STORAGE_CLASS).toBeUndefined();
    expect(parseConfig({ ...base, RUN_KEPT_DONE_SESSIONS_PER_PROJECT: '0' }).RUN_KEPT_DONE_SESSIONS_PER_PROJECT).toBe(
      0,
    );
    expect(() => parseConfig({ ...base, RUN_KEPT_DONE_SESSIONS_PER_PROJECT: '-1' })).toThrow(
      'RUN_KEPT_DONE_SESSIONS_PER_PROJECT',
    );
  });
  it('parses overrides and blank falls back to defaults', () => {
    const c = parseConfig({
      ...base,
      RUN_PLUGIN_MARKETPLACES: '{"a":"o/r"}',
      RUN_SETUP_TIMEOUT_SECONDS: '30',
    });
    expect(c.RUN_PLUGIN_MARKETPLACES).toEqual({ a: 'o/r' });
    expect(c.RUN_SETUP_TIMEOUT_SECONDS).toBe(30);
  });
  it.each(['[]', '"x"', '{"a":1}', 'nope'])('rejects RUN_PLUGIN_MARKETPLACES=%s', (v) => {
    expect(() => parseConfig({ ...base, RUN_PLUGIN_MARKETPLACES: v })).toThrow(/RUN_PLUGIN_MARKETPLACES/);
  });
  it.each([
    ['RUN_SETUP_TIMEOUT_SECONDS', '0'],
    ['RUN_SETUP_TIMEOUT_SECONDS', '3301'],
  ])('rejects %s=%s', (k, v) => {
    expect(() => parseConfig({ ...base, [k]: v })).toThrow(k);
  });
});

describe('PROVIDER_PLUGINS', () => {
  it('PROVIDER_PLUGINS defaults to github-code,github-board', () => {
    expect(parseConfig(base).PROVIDER_PLUGINS).toEqual(['github-code', 'github-board']);
  });

  it('PROVIDER_PLUGINS reads a comma separated list and ignores blanks and spaces', () => {
    expect(parseConfig({ ...base, PROVIDER_PLUGINS: ' gitlab-code , fake-board ,' }).PROVIDER_PLUGINS).toEqual([
      'gitlab-code',
      'fake-board',
    ]);
  });

  it('fake-code is refused in production', () => {
    const prod = {
      ...base,
      NODE_ENV: 'production',
      KUBE_MODE: 'incluster',
      RUN_VOLUME_STORAGE_CLASS: 'standard',
    };
    expect(() => parseConfig({ ...prod, PROVIDER_PLUGINS: 'github-code,fake-code' })).toThrow(/PROVIDER_PLUGINS/);
    expect(() => parseConfig({ ...prod, PROVIDER_PLUGINS: 'fake-board-board' })).toThrow(/PROVIDER_PLUGINS/);
    expect(parseConfig({ ...prod, PROVIDER_PLUGINS: 'github-code' }).PROVIDER_PLUGINS).toEqual(['github-code']);
  });

  it('fake plugins are allowed outside production', () => {
    expect(parseConfig({ ...base, PROVIDER_PLUGINS: 'fake-code,fake-board' }).PROVIDER_PLUGINS).toEqual([
      'fake-code',
      'fake-board',
    ]);
  });
});

describe('FAKE_STATE_DIR (R21)', () => {
  const root = mkdtempSync(join(tmpdir(), 'ws-root-'));
  writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages: []\n');
  const api = join(root, 'apps', 'api');
  const worker = join(root, 'apps', 'worker');
  mkdirSync(api, { recursive: true });
  mkdirSync(worker, { recursive: true });

  it('a relative dir resolves against the workspace root, the same from api and worker', () => {
    const fromApi = parseConfig({ ...base, FAKE_STATE_DIR: '.agentdesk/fake' }, { cwd: api }).FAKE_STATE_DIR;
    const fromWorker = parseConfig(base, { cwd: worker }).FAKE_STATE_DIR; // default '.agentdesk/fake'
    expect(fromApi).toBe(join(resolve(root), '.agentdesk/fake'));
    expect(fromWorker).toBe(fromApi);
  });

  it("the plugins get the same resolved dir as the host's own config, not the raw relative one", () => {
    // The fake plugin builds its store from this value: a raw relative dir would split the plugin's state (under the
    // api's or the worker's package dir) from the dev controller's and the kube fake's.
    const raw = { ...base, FAKE_STATE_DIR: '.agentdesk/fake' };
    expect(parsePluginConfig(raw, { cwd: api })['FAKE_STATE_DIR']).toBe(parseConfig(raw, { cwd: api }).FAKE_STATE_DIR);
    expect(parsePluginConfig(base, { cwd: worker })['FAKE_STATE_DIR']).toBe(join(resolve(root), '.agentdesk/fake'));
    expect(parsePluginConfig({ ...base, FAKE_STATE_DIR: '/tmp/x' }, { cwd: api })['FAKE_STATE_DIR']).toBe('/tmp/x');
  });

  it('an absolute dir is kept; no workspace root → relative to cwd', () => {
    expect(parseConfig({ ...base, FAKE_STATE_DIR: '/tmp/x' }, { cwd: api }).FAKE_STATE_DIR).toBe('/tmp/x');
    const lone = mkdtempSync(join(tmpdir(), 'no-ws-'));
    expect(findWorkspaceRoot(lone)).toBeNull();
    expect(parseConfig({ ...base, FAKE_STATE_DIR: 'state' }, { cwd: lone }).FAKE_STATE_DIR).toBe(join(lone, 'state'));
  });

  it('finds this repository root from the package dir', () => {
    expect(findWorkspaceRoot(process.cwd())).toBe(resolve(process.cwd(), '../..'));
  });
});

describe('production refuses dev-only settings', () => {
  it('rejects KUBE_MODE=fake (explicit or defaulted) in production', () => {
    expect(() => parseConfig({ ...base, NODE_ENV: 'production', KUBE_MODE: 'fake' })).toThrow(/KUBE_MODE/);
    expect(() => parseConfig({ ...base, NODE_ENV: 'production' })).toThrow(/KUBE_MODE/);
  });

  it('accepts a real KUBE_MODE in production and keeps the fake default in development', () => {
    const prod = { ...base, NODE_ENV: 'production', KUBE_MODE: 'incluster', RUN_VOLUME_STORAGE_CLASS: 'delete-class' };
    expect(parseConfig(prod).KUBE_MODE).toBe('incluster');
    expect(parseConfig(base).KUBE_MODE).toBe('fake');
  });

  describe('RUN_VOLUME_STORAGE_CLASS', () => {
    const prod = { ...base, NODE_ENV: 'production', KUBE_MODE: 'incluster' };

    it('is required in production, so run volumes never land on a retaining cluster default', () => {
      expect(() => parseConfig(prod)).toThrow(/RUN_VOLUME_STORAGE_CLASS/);
      expect(() => parseConfig({ ...prod, RUN_VOLUME_STORAGE_CLASS: '' })).toThrow(/RUN_VOLUME_STORAGE_CLASS/);
      expect(() => parseConfig({ ...prod, RUN_VOLUME_STORAGE_CLASS: '  ' })).toThrow(/RUN_VOLUME_STORAGE_CLASS/);
    });

    it('accepts a named class in production', () => {
      expect(parseConfig({ ...prod, RUN_VOLUME_STORAGE_CLASS: 'delete-class' }).RUN_VOLUME_STORAGE_CLASS).toBe(
        'delete-class',
      );
    });

    it('stays optional in development and test', () => {
      expect(parseConfig(base).RUN_VOLUME_STORAGE_CLASS).toBeUndefined();
      expect(parseConfig({ ...base, NODE_ENV: 'test' }).RUN_VOLUME_STORAGE_CLASS).toBeUndefined();
    });
  });
});

describe('BOT_NAME', () => {
  it('defaults to agentdesk[bot], also when blank', () => {
    expect(parseConfig(base).BOT_NAME).toBe('agentdesk[bot]');
    expect(parseConfig({ ...base, BOT_NAME: '' }).BOT_NAME).toBe('agentdesk[bot]');
  });

  it('an explicit BOT_NAME wins', () => {
    expect(parseConfig({ ...base, BOT_NAME: 'custom[bot]' }).BOT_NAME).toBe('custom[bot]');
  });
});

describe('deployment GitHub App keys', () => {
  it('GITHUB_APP_* keys are not read and a partial set no longer fails', () => {
    const cfg = parseConfig({
      ...base,
      GITHUB_APP_ID: '1',
      GITHUB_APP_SLUG: 'agent-desk-devlocal',
      GITHUB_PRIVATE_KEY: 'pem',
      GITHUB_WEBHOOK_SECRET: 'w',
    });
    expect(cfg).not.toHaveProperty('GITHUB_APP_ID');
    expect(cfg).not.toHaveProperty('GITHUB_APP_SLUG');
    expect(cfg).not.toHaveProperty('GITHUB_PRIVATE_KEY');
    expect(cfg).not.toHaveProperty('GITHUB_WEBHOOK_SECRET');
    expect(cfg.BOT_NAME).toBe('agentdesk[bot]');
  });

  it('keeps the sign-in client keys', () => {
    const cfg = parseConfig({ ...base, GITHUB_CLIENT_ID: 'c', GITHUB_CLIENT_SECRET: 's' });
    expect(cfg.GITHUB_CLIENT_ID).toBe('c');
    expect(cfg.GITHUB_CLIENT_SECRET).toBe('s');
  });
});

describe('AGENT_MODELS_SOURCE', () => {
  it('defaults to live, treats blank as the default and accepts builtin', () => {
    expect(parseConfig(base).AGENT_MODELS_SOURCE).toBe('live');
    expect(parseConfig({ ...base, AGENT_MODELS_SOURCE: '' }).AGENT_MODELS_SOURCE).toBe('live');
    expect(parseConfig({ ...base, AGENT_MODELS_SOURCE: 'builtin' }).AGENT_MODELS_SOURCE).toBe('builtin');
  });

  it('rejects any other value', () => {
    expect(() => parseConfig({ ...base, AGENT_MODELS_SOURCE: 'other' })).toThrow();
  });
});

describe('PLATFORM_ADMIN_EMAILS', () => {
  it('drops a leftover PLATFORM_ADMIN_EMAILS', () => {
    expect('PLATFORM_ADMIN_EMAILS' in parseConfig({ ...base, PLATFORM_ADMIN_EMAILS: 'a@x.io' })).toBe(false);
  });
});

describe('MODEL_PRICES_SOURCE', () => {
  it('defaults to litellm, treats blank as the default and accepts fake and off', () => {
    expect(parseConfig(base).MODEL_PRICES_SOURCE).toBe('litellm');
    expect(parseConfig({ ...base, MODEL_PRICES_SOURCE: '' }).MODEL_PRICES_SOURCE).toBe('litellm');
    expect(parseConfig({ ...base, MODEL_PRICES_SOURCE: 'fake' }).MODEL_PRICES_SOURCE).toBe('fake');
    expect(parseConfig({ ...base, MODEL_PRICES_SOURCE: 'off' }).MODEL_PRICES_SOURCE).toBe('off');
  });

  it('rejects any other value', () => {
    expect(() => parseConfig({ ...base, MODEL_PRICES_SOURCE: 'other' })).toThrow();
  });

  it('rejects fake in production', () => {
    expect(() =>
      parseConfig({
        ...base,
        NODE_ENV: 'production',
        KUBE_MODE: 'incluster',
        RUN_VOLUME_STORAGE_CLASS: 'sc',
        MODEL_PRICES_SOURCE: 'fake',
      }),
    ).toThrow(/MODEL_PRICES_SOURCE/);
  });
});

describe('AUTH_OIDC_PROVIDERS', () => {
  const provider = {
    id: 'okta',
    name: 'Okta',
    issuer: 'https://idp.example.com',
    clientId: 'cid',
    clientSecretName: 'oidc-okta',
  };

  it('defaults to no provider and treats blank as the default', () => {
    expect(parseConfig(base).AUTH_OIDC_PROVIDERS).toEqual([]);
    expect(parseConfig({ ...base, AUTH_OIDC_PROVIDERS: '' }).AUTH_OIDC_PROVIDERS).toEqual([]);
  });

  it('parses a JSON array of providers', () => {
    const cfg = parseConfig({ ...base, AUTH_OIDC_PROVIDERS: JSON.stringify([provider]) });
    expect(cfg.AUTH_OIDC_PROVIDERS).toEqual([provider]);
  });

  it('refuses an http issuer', () => {
    expect(() =>
      parseConfig({
        ...base,
        AUTH_OIDC_PROVIDERS: JSON.stringify([{ ...provider, issuer: 'http://idp.example.com' }]),
      }),
    ).toThrow();
  });

  it('accepts an http issuer only while the dev login is on', () => {
    const http = JSON.stringify([{ ...provider, issuer: 'http://localhost:3000/dev/oidc' }]);
    expect(
      parseConfig({ ...base, AUTH_DEV_LOGIN: 'true', AUTH_OIDC_PROVIDERS: http }).AUTH_OIDC_PROVIDERS,
    ).toHaveLength(1);
    expect(() => parseConfig({ ...base, AUTH_DEV_LOGIN: 'false', AUTH_OIDC_PROVIDERS: http })).toThrow();
    expect(() => parseConfig({ ...base, AUTH_OIDC_PROVIDERS: http })).toThrow();
  });

  it('refuses an http issuer in production, where the dev login is refused too', () => {
    const http = JSON.stringify([{ ...provider, issuer: 'http://localhost:3000/dev/oidc' }]);
    expect(() =>
      parseConfig({
        ...base,
        NODE_ENV: 'production',
        AUTH_DEV_LOGIN: 'true',
        RUN_VOLUME_STORAGE_CLASS: 'sc',
        KUBE_MODE: 'incluster',
        AUTH_OIDC_PROVIDERS: http,
      }),
    ).toThrow();
  });

  it('still refuses credentials in an http issuer while the dev login is on', () => {
    const http = JSON.stringify([{ ...provider, issuer: 'http://user:pw@localhost:3000/dev/oidc' }]);
    expect(() => parseConfig({ ...base, AUTH_DEV_LOGIN: 'true', AUTH_OIDC_PROVIDERS: http })).toThrow();
  });

  it.each([
    ['an id that is not a slug', { id: 'Not A Slug' }],
    ['an empty name', { name: '' }],
    ['a name over 40 characters', { name: 'x'.repeat(41) }],
    ['a secret name that is not a safe name', { clientSecretName: '../x' }],
  ])('refuses %s', (_label, patch) => {
    expect(() => parseConfig({ ...base, AUTH_OIDC_PROVIDERS: JSON.stringify([{ ...provider, ...patch }]) })).toThrow();
  });

  it('refuses two providers with one id', () => {
    expect(() => parseConfig({ ...base, AUTH_OIDC_PROVIDERS: JSON.stringify([provider, provider]) })).toThrow();
  });

  it('refuses an id that names the built-in GitHub method', () => {
    expect(() =>
      parseConfig({ ...base, AUTH_OIDC_PROVIDERS: JSON.stringify([{ ...provider, id: 'github' }]) }),
    ).toThrow();
  });
});

describe('MODEL_PRICES_URL', () => {
  it('is undefined when unset or blank', () => {
    expect(parseConfig(base).MODEL_PRICES_URL).toBeUndefined();
    expect(parseConfig({ ...base, MODEL_PRICES_URL: '' }).MODEL_PRICES_URL).toBeUndefined();
  });

  it('accepts an https url', () => {
    expect(parseConfig({ ...base, MODEL_PRICES_URL: 'https://prices.example/x.json' }).MODEL_PRICES_URL).toBe(
      'https://prices.example/x.json',
    );
  });

  it.each([
    'http://prices.example/x.json',
    'file:///etc/passwd',
    'ftp://prices.example/x.json',
    'https://u:p@h/x',
    'https://h/x#f',
    `https://h/${'a'.repeat(2049)}`,
    'not a url',
  ])('rejects %s', (value) => {
    expect(() => parseConfig({ ...base, MODEL_PRICES_URL: value })).toThrow(/MODEL_PRICES_URL/);
  });
});

describe('RESOURCE_POOL_*', () => {
  it('unset pool keys parse to unset and startup does not fail', () => {
    const c = parseConfig(base);
    expect(c.RESOURCE_POOL_CPU_MILLICORES).toBeUndefined();
    expect(c.RESOURCE_POOL_MEMORY_MIB).toBeUndefined();
    expect(poolFromConfig(c)).toBeNull();
    const blank = parseConfig({ ...base, RESOURCE_POOL_CPU_MILLICORES: '', RESOURCE_POOL_MEMORY_MIB: ' ' });
    expect(blank.RESOURCE_POOL_CPU_MILLICORES).toBeUndefined();
    expect(blank.RESOURCE_POOL_MEMORY_MIB).toBeUndefined();
  });

  it('pool keys parse as integers', () => {
    const c = parseConfig({ ...base, RESOURCE_POOL_CPU_MILLICORES: '16000', RESOURCE_POOL_MEMORY_MIB: '32768' });
    expect(c.RESOURCE_POOL_CPU_MILLICORES).toBe(16000);
    expect(c.RESOURCE_POOL_MEMORY_MIB).toBe(32768);
    expect(poolFromConfig(c)).toEqual({ cpuMillicores: 16000, memoryMiB: 32768 });
  });

  it('a pool with only one key set is treated as unset', () => {
    expect(poolFromConfig(parseConfig({ ...base, RESOURCE_POOL_CPU_MILLICORES: '16000' }))).toBeNull();
  });

  it.each(['1.5', 'abc', '-1'])('rejects %s', (value) => {
    expect(() => parseConfig({ ...base, RESOURCE_POOL_CPU_MILLICORES: value })).toThrow(/RESOURCE_POOL_CPU_MILLICORES/);
  });
});

describe('.env.example price keys', () => {
  it('lists fake prices and an empty url line', () => {
    const text = readFileSync(resolve(__dirname, '../../../.env.example'), 'utf8');
    expect(text).toMatch(/^MODEL_PRICES_SOURCE=fake$/m);
    expect(text).toMatch(/^MODEL_PRICES_URL=$/m);
  });
});

describe('database owner and admin URLs', () => {
  it('are optional in the app config, so api and worker start without them', () => {
    const { DATABASE_OWNER_URL: _owner, DATABASE_ADMIN_URL: _admin, ...appOnly } = base;
    const c = parseConfig(appOnly);
    expect(c.DATABASE_OWNER_URL).toBeUndefined();
    expect(c.DATABASE_ADMIN_URL).toBeUndefined();
  });
});

describe('app images run in production mode', () => {
  it.each(['apps/api/Dockerfile', 'apps/worker/Dockerfile'])(
    '%s sets NODE_ENV=production in the runtime stage',
    (file) => {
      const text = readFileSync(resolve(__dirname, '../../../', file), 'utf8');
      const runtime = text.slice(text.lastIndexOf('AS runtime'));
      expect(runtime).toMatch(/^ENV NODE_ENV=production$/m);
    },
  );
});
