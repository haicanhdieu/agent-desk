import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { agentPluginId } from '@agentdesk/plugin-sdk';
import {
  agentPluginConfig,
  assertBrokerConfig,
  findWorkspaceRoot,
  refusesUnverifiedSignIn,
  parseConfig,
  parsePluginConfig,
  poolFromConfig,
  defaultProviderPlugins,
} from '../src/config';
import { BUILTIN_AGENT_PACKAGES } from '../src/providers/builtin';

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
    expect(c.RUN_SETUP_TIMEOUT_SECONDS).toBe(600);
    expect(c.RUN_VOLUME_STORAGE_CLASS).toBeUndefined();
    expect(c.RUN_IDLE_END_SECONDS).toBe(300);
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
  it('HOST defaults to this machine outside production, can be widened, and blank falls back to the default', () => {
    expect(parseConfig(base).HOST).toBe('127.0.0.1');
    expect(parseConfig({ ...base, NODE_ENV: 'test' }).HOST).toBe('127.0.0.1');
    expect(parseConfig({ ...base, HOST: '0.0.0.0' }).HOST).toBe('0.0.0.0');
    expect(parseConfig({ ...base, HOST: '' }).HOST).toBe('127.0.0.1');
  });
  it('TRUSTED_PROXY_CIDRS reads a comma separated CIDR list, empty by default, and refuses a bare address', () => {
    expect(parseConfig(base).TRUSTED_PROXY_CIDRS).toEqual([]);
    expect(parseConfig({ ...base, TRUSTED_PROXY_CIDRS: ' 10.0.0.0/8 , fd00::/8 ,' }).TRUSTED_PROXY_CIDRS).toEqual([
      '10.0.0.0/8',
      'fd00::/8',
    ]);
    expect(() => parseConfig({ ...base, TRUSTED_PROXY_CIDRS: '10.0.0.5' })).toThrow('TRUSTED_PROXY_CIDRS');
  });
  it('TRUSTED_PROXY_CIDRS refuses an address that is not an IP and a /0 prefix', () => {
    expect(() => parseConfig({ ...base, TRUSTED_PROXY_CIDRS: '999.1.1.1/8' })).toThrow('valid IP address');
    expect(() => parseConfig({ ...base, TRUSTED_PROXY_CIDRS: '0.0.0.0/0' })).toThrow('/0 prefix');
    expect(() => parseConfig({ ...base, TRUSTED_PROXY_CIDRS: '10.0.0.0/8,::/0' })).toThrow('/0 prefix');
  });
  it('RUN_IDLE_END_SECONDS is a test seam: blank is the default, below 1 is refused', () => {
    expect(parseConfig({ ...base, RUN_IDLE_END_SECONDS: '5' }).RUN_IDLE_END_SECONDS).toBe(5);
    expect(parseConfig({ ...base, RUN_IDLE_END_SECONDS: '' }).RUN_IDLE_END_SECONDS).toBe(300);
    expect(() => parseConfig({ ...base, RUN_IDLE_END_SECONDS: '0' })).toThrow('RUN_IDLE_END_SECONDS');
  });
  it('has no platform kept-done cap: the project setting replaced it', () => {
    expect(parseConfig({ ...base, RUN_KEPT_DONE_SESSIONS_PER_PROJECT: '3' })).not.toHaveProperty(
      'RUN_KEPT_DONE_SESSIONS_PER_PROJECT',
    );
  });
  it('parses volume settings; a blank storage class is unset', () => {
    expect(parseConfig({ ...base, RUN_VOLUME_STORAGE_CLASS: 'agentdesk-run-volumes' }).RUN_VOLUME_STORAGE_CLASS).toBe(
      'agentdesk-run-volumes',
    );
    expect(parseConfig({ ...base, RUN_VOLUME_STORAGE_CLASS: '' }).RUN_VOLUME_STORAGE_CLASS).toBeUndefined();
  });
  it('parses overrides and blank falls back to defaults', () => {
    const c = parseConfig({
      ...base,
      RUN_SETUP_TIMEOUT_SECONDS: '30',
    });
    expect(c.RUN_SETUP_TIMEOUT_SECONDS).toBe(30);
  });
  it.each([
    ['RUN_SETUP_TIMEOUT_SECONDS', '0'],
    ['RUN_SETUP_TIMEOUT_SECONDS', '3301'],
  ])('rejects %s=%s', (k, v) => {
    expect(() => parseConfig({ ...base, [k]: v })).toThrow(k);
  });
});

describe('PROVIDER_PLUGINS', () => {
  it('PROVIDER_PLUGINS defaults to the github connector and every builtin agent', () => {
    expect(parseConfig(base).PROVIDER_PLUGINS).toEqual([
      'github-code',
      'github-board',
      ...BUILTIN_AGENT_PACKAGES.map((p) => agentPluginId(p.manifest)),
    ]);
    expect(parseConfig(base).PROVIDER_PLUGINS).toHaveLength(2 + BUILTIN_AGENT_PACKAGES.length);
  });

  it('the default derives the agent ids from the manifests it is given', () => {
    expect(defaultProviderPlugins([{ id: 'vendor-x' }, { id: 'vendor-y' }])).toEqual([
      'github-code',
      'github-board',
      'vendor-x-agent',
      'vendor-y-agent',
    ]);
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
      TEMPORAL_ALLOW_PLAINTEXT: 'true',
      RUN_POD_RUNTIME_CLASS: 'gvisor',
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

describe('agent plugin settings', () => {
  const app = {
    AGENTDESK_GEMINI_OAUTH_CLIENT_ID: 'fake-client-id',
    AGENTDESK_GEMINI_OAUTH_CLIENT_SECRET: 'fake-client-secret',
  };

  it('parses the Google app of Gemini CLI, and leaves it unset when absent or blank', () => {
    expect(parseConfig({ ...base, ...app })).toMatchObject(app);
    const blank = { AGENTDESK_GEMINI_OAUTH_CLIENT_ID: '', AGENTDESK_GEMINI_OAUTH_CLIENT_SECRET: '  ' };
    for (const env of [base, { ...base, ...blank }]) {
      const config = parseConfig(env);
      expect(config.AGENTDESK_GEMINI_OAUTH_CLIENT_ID).toBeUndefined();
      expect(config.AGENTDESK_GEMINI_OAUTH_CLIENT_SECRET).toBeUndefined();
    }
  });

  it('hands an agent plugin those keys and no other part of the config', () => {
    const declared = [...Object.keys(app), 'DATABASE_APP_URL'];
    expect(agentPluginConfig(parseConfig({ ...base, ...app }), declared)).toStrictEqual(app);
  });

  it('hands none of them to an agent plugin that declares no key', () => {
    expect(agentPluginConfig(parseConfig({ ...base, ...app }), undefined)).toStrictEqual({});
  });
});

describe('PLUGINS_DEFAULT_ENABLED', () => {
  it('is true when unset or blank (BR-6)', () => {
    expect(parseConfig(base).PLUGINS_DEFAULT_ENABLED).toBe(true);
    expect(parseConfig({ ...base, PLUGINS_DEFAULT_ENABLED: '' }).PLUGINS_DEFAULT_ENABLED).toBe(true);
    expect(parseConfig({ ...base, PLUGINS_DEFAULT_ENABLED: '  ' }).PLUGINS_DEFAULT_ENABLED).toBe(true);
  });

  it('reads true and false (BR-7)', () => {
    expect(parseConfig({ ...base, PLUGINS_DEFAULT_ENABLED: 'true' }).PLUGINS_DEFAULT_ENABLED).toBe(true);
    expect(parseConfig({ ...base, PLUGINS_DEFAULT_ENABLED: 'false' }).PLUGINS_DEFAULT_ENABLED).toBe(false);
  });

  it('refuses any other value', () => {
    expect(() => parseConfig({ ...base, PLUGINS_DEFAULT_ENABLED: 'maybe' })).toThrow(/PLUGINS_DEFAULT_ENABLED/);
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
    const prod = {
      ...base,
      NODE_ENV: 'production',
      KUBE_MODE: 'incluster',
      RUN_VOLUME_STORAGE_CLASS: 'delete-class',
      TEMPORAL_ALLOW_PLAINTEXT: 'true',
      RUN_POD_RUNTIME_CLASS: 'gvisor',
    };
    expect(parseConfig(prod).KUBE_MODE).toBe('incluster');
    expect(parseConfig(base).KUBE_MODE).toBe('fake');
  });

  describe('RUN_VOLUME_STORAGE_CLASS', () => {
    const prod = {
      ...base,
      NODE_ENV: 'production',
      KUBE_MODE: 'incluster',
      TEMPORAL_ALLOW_PLAINTEXT: 'true',
      RUN_POD_RUNTIME_CLASS: 'gvisor',
    };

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

describe('Temporal connection security', () => {
  const prod = {
    ...base,
    NODE_ENV: 'production',
    KUBE_MODE: 'incluster',
    RUN_VOLUME_STORAGE_CLASS: 'sc',
    RUN_POD_RUNTIME_CLASS: 'gvisor',
  };

  it('production refuses a Temporal connection that proves nothing about the caller', () => {
    expect(() => parseConfig(prod)).toThrow(/TEMPORAL_TLS/);
    // TLS with the system CAs encrypts, but anyone may still call: not enough on its own.
    expect(() => parseConfig({ ...prod, TEMPORAL_TLS: 'true' })).toThrow(/TEMPORAL_TLS/);
  });

  it('production accepts mTLS, an API key, or an explicit plaintext opt-in', () => {
    expect(
      parseConfig({ ...prod, TEMPORAL_TLS_CERT_FILE: '/c.pem', TEMPORAL_TLS_KEY_FILE: '/k.pem' })
        .TEMPORAL_TLS_CERT_FILE,
    ).toBe('/c.pem');
    expect(parseConfig({ ...prod, TEMPORAL_API_KEY: 'k' }).TEMPORAL_API_KEY).toBe('k');
    expect(parseConfig({ ...prod, TEMPORAL_ALLOW_PLAINTEXT: 'true' }).TEMPORAL_ALLOW_PLAINTEXT).toBe(true);
  });

  it('a client certificate and its key come together', () => {
    expect(() => parseConfig({ ...base, TEMPORAL_TLS_CERT_FILE: '/c.pem' })).toThrow(/TEMPORAL_TLS_CERT_FILE/);
    expect(() => parseConfig({ ...base, TEMPORAL_TLS_KEY_FILE: '/k.pem' })).toThrow(/TEMPORAL_TLS_CERT_FILE/);
  });

  it('development keeps a plain connection by default', () => {
    const c = parseConfig(base);
    expect(c.TEMPORAL_TLS).toBe(false);
    expect(c.TEMPORAL_API_KEY).toBeUndefined();
    expect(c.TEMPORAL_ALLOW_PLAINTEXT).toBe(false);
  });
});

describe('run pod runtime', () => {
  const prod = {
    ...base,
    NODE_ENV: 'production',
    KUBE_MODE: 'incluster',
    RUN_VOLUME_STORAGE_CLASS: 'sc',
    TEMPORAL_ALLOW_PLAINTEXT: 'true',
  };

  it('production refuses run pods on the shared node kernel unless an operator opts in', () => {
    expect(() => parseConfig(prod)).toThrow(/RUN_POD_RUNTIME_CLASS/);
    expect(parseConfig({ ...prod, RUN_POD_RUNTIME_CLASS: 'gvisor' }).RUN_POD_RUNTIME_CLASS).toBe('gvisor');
    expect(parseConfig({ ...prod, RUN_POD_ALLOW_SHARED_KERNEL: 'true' }).RUN_POD_ALLOW_SHARED_KERNEL).toBe(true);
  });

  it('development needs no runtime class, and the user namespace is off unless set', () => {
    const c = parseConfig(base);
    expect(c.RUN_POD_RUNTIME_CLASS).toBeUndefined();
    expect(c.RUN_POD_ALLOW_SHARED_KERNEL).toBe(false);
    expect(c.RUN_POD_USER_NAMESPACE).toBe(false);
    expect(parseConfig({ ...base, RUN_POD_USER_NAMESPACE: 'true' }).RUN_POD_USER_NAMESPACE).toBe(true);
  });
});

describe('run network policy', () => {
  const prod = {
    ...base,
    NODE_ENV: 'production',
    KUBE_MODE: 'incluster',
    RUN_VOLUME_STORAGE_CLASS: 'sc',
    TEMPORAL_ALLOW_PLAINTEXT: 'true',
    RUN_POD_RUNTIME_CLASS: 'gvisor',
  };

  it('defaults to managed with no extra CIDRs', () => {
    const c = parseConfig(base);
    expect(c.RUN_NETWORK_POLICY).toBe('managed');
    expect(c.RUN_EGRESS_ALLOW_CIDRS).toEqual([]);
  });

  it('production refuses off and accepts managed or external', () => {
    expect(() => parseConfig({ ...prod, RUN_NETWORK_POLICY: 'off' })).toThrow(/RUN_NETWORK_POLICY/);
    expect(parseConfig({ ...prod, RUN_NETWORK_POLICY: 'external' }).RUN_NETWORK_POLICY).toBe('external');
    expect(parseConfig(prod).RUN_NETWORK_POLICY).toBe('managed');
    expect(parseConfig({ ...base, RUN_NETWORK_POLICY: 'off' }).RUN_NETWORK_POLICY).toBe('off');
  });

  it('reads extra CIDRs from a comma list and refuses anything that is not a CIDR', () => {
    expect(parseConfig({ ...base, RUN_EGRESS_ALLOW_CIDRS: ' 10.1.2.0/24, fd00::/8 ,' }).RUN_EGRESS_ALLOW_CIDRS).toEqual(
      ['10.1.2.0/24', 'fd00::/8'],
    );
    expect(() => parseConfig({ ...base, RUN_EGRESS_ALLOW_CIDRS: '10.1.2.0' })).toThrow(/RUN_EGRESS_ALLOW_CIDRS/);
    expect(() => parseConfig({ ...base, RUN_EGRESS_ALLOW_CIDRS: 'example.com/24' })).toThrow(/RUN_EGRESS_ALLOW_CIDRS/);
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

  it('GITHUB_CLIENT_ID and AUTH_OIDC_PROVIDERS no longer enable sign-in', () => {
    const cfg = parseConfig({
      ...base,
      GITHUB_CLIENT_ID: 'c',
      GITHUB_CLIENT_SECRET: 's',
      AUTH_OIDC_PROVIDERS: 'not json at all',
    });
    expect(cfg).not.toHaveProperty('GITHUB_CLIENT_ID');
    expect(cfg).not.toHaveProperty('GITHUB_CLIENT_SECRET');
    expect(cfg).not.toHaveProperty('AUTH_OIDC_PROVIDERS');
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

describe('credential broker config', () => {
  const prod = {
    ...base,
    NODE_ENV: 'production',
    KUBE_MODE: 'incluster',
    RUN_VOLUME_STORAGE_CLASS: 'delete-class',
    TEMPORAL_ALLOW_PLAINTEXT: 'true',
    RUN_POD_RUNTIME_CLASS: 'gvisor',
  };
  const wired = {
    RUN_CREDENTIAL_BROKER: 'on',
    BROKER_PROXY_URL: 'http://broker.agentdesk-broker:3128',
    BROKER_HEALTH_URL: 'http://broker.agentdesk-broker:3129/healthz',
    BROKER_POD_SELECTOR: 'namespace=agentdesk-broker,app=broker',
  };

  it('defaults: the broker on, ports, namespace, cache and the fake host ports', () => {
    const c = parseConfig(base);
    expect(c.RUN_CREDENTIAL_BROKER).toBe('on');
    expect(c.BROKER_PROXY_URL).toBeUndefined();
    expect(c.BROKER_HEALTH_URL).toBeUndefined();
    expect(c.BROKER_POD_SELECTOR).toBeUndefined();
    expect(c.BROKER_NAMESPACE).toBe('agentdesk-broker');
    expect(c.BROKER_PROXY_PORT).toBe(3128);
    expect(c.BROKER_HEALTH_PORT).toBe(3129);
    expect(c.BROKER_GRANT_CACHE_SECONDS).toBe(10);
    expect(c.RUN_ALLOW_UNVERIFIED_SIGNIN).toBe(false);
    expect(c.FAKE_HOSTS_PORT).toBe(3443);
    expect(c.FAKE_GATEWAY_HOST_PORT).toBe(3444);
  });

  it('refuses an https broker proxy URL: the broker serves plain HTTP', () => {
    expect(() => parseConfig({ ...base, BROKER_PROXY_URL: 'https://broker.agentdesk-broker:3128' })).toThrow(
      /BROKER_PROXY_URL/,
    );
  });

  it('off is refused in production and allowed in development', () => {
    expect(() => assertBrokerConfig(parseConfig({ ...prod, RUN_CREDENTIAL_BROKER: 'off' }))).toThrow(
      /RUN_CREDENTIAL_BROKER=off/,
    );
    expect(() => assertBrokerConfig(parseConfig({ ...base, RUN_CREDENTIAL_BROKER: 'off' }))).not.toThrow();
    expect(() => assertBrokerConfig(parseConfig({ ...base, RUN_CREDENTIAL_BROKER: '' }))).not.toThrow();
  });

  it('a blank RUN_CREDENTIAL_BROKER is on, and RUN_CREDENTIAL_PROXY is no longer a key', () => {
    expect(parseConfig({ ...base, RUN_CREDENTIAL_BROKER: '' }).RUN_CREDENTIAL_BROKER).toBe('on');
    expect(parseConfig({ ...base, RUN_CREDENTIAL_PROXY: 'off' })).not.toHaveProperty('RUN_CREDENTIAL_PROXY');
  });

  it('refuses a broker that is on without each of the three keys outside fake mode', () => {
    for (const key of ['BROKER_PROXY_URL', 'BROKER_HEALTH_URL', 'BROKER_POD_SELECTOR']) {
      const env = { ...prod, ...wired, [key]: '' };
      expect(() => assertBrokerConfig(parseConfig(env))).toThrow(key);
    }
    expect(() => assertBrokerConfig(parseConfig({ ...prod, ...wired }))).not.toThrow();
  });

  it('allows the three keys unset in fake mode, and does not check them with the broker off', () => {
    expect(() => assertBrokerConfig(parseConfig({ ...base, RUN_CREDENTIAL_BROKER: 'on' }))).not.toThrow();
    expect(() => assertBrokerConfig(parseConfig({ ...base, RUN_CREDENTIAL_BROKER: 'off' }))).not.toThrow();
  });

  it('parses the pod selector into a namespace and labels', () => {
    expect(parseConfig({ ...base, ...wired }).BROKER_POD_SELECTOR).toEqual({
      namespace: 'agentdesk-broker',
      labels: { app: 'broker' },
    });
  });

  it('refuses a bad pod selector, a proxy URL with userinfo and a non-http URL', () => {
    expect(() => parseConfig({ ...base, BROKER_POD_SELECTOR: 'app=broker' })).toThrow('BROKER_POD_SELECTOR');
    expect(() => parseConfig({ ...base, BROKER_POD_SELECTOR: 'namespace=x' })).toThrow('BROKER_POD_SELECTOR');
    expect(() => parseConfig({ ...base, BROKER_POD_SELECTOR: 'namespace=x,broken' })).toThrow('BROKER_POD_SELECTOR');
    expect(() => parseConfig({ ...base, BROKER_PROXY_URL: 'http://u:p@broker:3128' })).toThrow('BROKER_PROXY_URL');
    expect(() => parseConfig({ ...base, BROKER_PROXY_URL: 'ftp://broker:3128' })).toThrow('BROKER_PROXY_URL');
  });

  it('refuses unverified sign-in only in production with the broker on and no opt-in', () => {
    const on = parseConfig({ ...prod, ...wired });
    expect(refusesUnverifiedSignIn(on)).toBe(true);
    const opted = parseConfig({ ...prod, ...wired, RUN_ALLOW_UNVERIFIED_SIGNIN: 'true' });
    expect(refusesUnverifiedSignIn(opted)).toBe(false);
    const off = parseConfig({ ...prod, RUN_CREDENTIAL_BROKER: 'off' });
    expect(refusesUnverifiedSignIn(off)).toBe(false);
    const dev = parseConfig({ ...base, RUN_CREDENTIAL_BROKER: 'on' });
    expect(refusesUnverifiedSignIn(dev)).toBe(false);
  });

  it('still starts when a deployment sets a RUN_ALLOW_ key that was removed, and drops it', () => {
    const c = parseConfig({ ...prod, ...wired, RUN_ALLOW_REMOVED_SETTING: 'true' });
    expect(c).not.toHaveProperty('RUN_ALLOW_REMOVED_SETTING');
  });

  it('.env.example runs local dev through the broker', () => {
    const text = readFileSync(resolve(__dirname, '../../../.env.example'), 'utf8');
    expect(text).toMatch(/^RUN_CREDENTIAL_BROKER=on$/m);
    expect(text).toMatch(/^BROKER_PROXY_URL=http:\/\/127\.0\.0\.1:3128$/m);
    expect(text).toMatch(/^BROKER_HEALTH_URL=http:\/\/127\.0\.0\.1:3129\/healthz$/m);
    expect(text).toMatch(/^FAKE_HOSTS_PORT=3443$/m);
    expect(text).toMatch(/^FAKE_GATEWAY_HOST_PORT=3444$/m);
    expect(text).toMatch(/^RUN_EGRESS_ALLOW_CIDRS=127\.0\.0\.0\/8,::1\/128$/m);
  });
});

describe('BROKER_COLLECT_URL', () => {
  it('defaults to the local broker health address in fake mode', () => {
    expect(parseConfig(base).BROKER_COLLECT_URL).toBe('http://127.0.0.1:3129');
    expect(parseConfig({ ...base, BROKER_HEALTH_PORT: '4999' }).BROKER_COLLECT_URL).toBe('http://127.0.0.1:4999');
  });

  it('stays unset outside fake mode, which means no collecting', () => {
    expect(parseConfig({ ...base, KUBE_MODE: 'kubeconfig' }).BROKER_COLLECT_URL).toBeUndefined();
    expect(
      parseConfig({ ...base, KUBE_MODE: 'incluster', BROKER_COLLECT_URL: ' ' }).BROKER_COLLECT_URL,
    ).toBeUndefined();
  });

  it('takes a plain http address and refuses https and user info', () => {
    const at = (BROKER_COLLECT_URL: string) => parseConfig({ ...base, KUBE_MODE: 'incluster', BROKER_COLLECT_URL });
    expect(at('http://broker-collect.broker:3129').BROKER_COLLECT_URL).toBe('http://broker-collect.broker:3129');
    expect(() => at('https://broker-collect.broker:3129')).toThrow('BROKER_COLLECT_URL');
    expect(() => at('http://u:p@broker-collect.broker:3129')).toThrow('BROKER_COLLECT_URL');
  });
});
