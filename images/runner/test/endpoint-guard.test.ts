import { createServer, type AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { checkEndpoint, isBlockedAddress } from '../agents/endpoint-guard.mjs';
import { runEntrypoint } from './harness.js';

const lookupTo = (addresses: string[]) => async () => addresses.map((address) => ({ address }));
const failingLookup = async () => {
  throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
};

describe('endpoint guard: address classification', () => {
  it.each([
    '10.0.0.5',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '192.168.1.1',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    '::',
    'fe80::1',
    'fd00::1',
    '::ffff:10.0.0.1',
    '64:ff9b::7f00:1',
    'fe80::1%eth0',
  ])('blocks %s', (a) => {
    expect(isBlockedAddress(a)).toBe(true);
  });

  it.each(['93.184.216.34', '8.8.8.8', '2606:2800:220:1:248:1893:25c8:1946', '::ffff:8.8.8.8'])('allows %s', (a) => {
    expect(isBlockedAddress(a)).toBe(false);
  });

  it('blocks something that is not an IP (fail closed)', () => {
    expect(isBlockedAddress('not-an-ip')).toBe(true);
  });
});

describe('endpoint guard: checkEndpoint', () => {
  it('refuses a name that resolves to a private address', async () => {
    expect(await checkEndpoint('https://llm.example.com/v1', lookupTo(['10.1.2.3']))).toBe('blocked');
  });

  it('refuses when any one of several addresses is private', async () => {
    expect(await checkEndpoint('https://llm.example.com', lookupTo(['93.184.216.34', '169.254.169.254']))).toBe(
      'blocked',
    );
  });

  it('accepts a name that resolves only to public addresses', async () => {
    expect(await checkEndpoint('https://llm.example.com:8443/v1', lookupTo(['93.184.216.34']))).toBe('ok');
  });

  it('judges an IP literal without resolving it', async () => {
    expect(await checkEndpoint('https://[::1]:8443/x', failingLookup)).toBe('blocked');
    expect(await checkEndpoint('https://10.0.0.1/x', failingLookup)).toBe('blocked');
    expect(await checkEndpoint('https://93.184.216.34/x', failingLookup)).toBe('ok');
  });

  it('refuses localhost and its subdomains', async () => {
    expect(await checkEndpoint('https://localhost:11434', lookupTo(['93.184.216.34']))).toBe('blocked');
    expect(await checkEndpoint('https://a.localhost', lookupTo(['93.184.216.34']))).toBe('blocked');
  });

  it('refuses an address that is not a URL (fail closed)', async () => {
    expect(await checkEndpoint('ht tp://x', lookupTo(['93.184.216.34']))).toBe('blocked');
  });

  it('reports a name that does not resolve, so the caller can warn', async () => {
    expect(await checkEndpoint('https://gone.example.com', failingLookup)).toBe('unresolved');
  });
});

describe('entrypoint: agent address check at pod start', () => {
  const GIT = { '.git/HEAD': 'ref: refs/heads/main' };
  const resolveTo = (host: string, addresses: string[]) => JSON.stringify({ [host]: addresses });

  it.each([
    ['claude', { ANTHROPIC_BASE_URL: 'https://llm.example.com/v1' }],
    [
      'opencode',
      {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          provider: { agentdesk: { options: { baseURL: 'https://llm.example.com/v1' } } },
        }),
      },
    ],
  ])('%s: a name that resolves to a private address makes the agent refuse to start', async (agent, env) => {
    const r = await runEntrypoint(
      { AGENT: agent, ...env, AGENTDESK_GUARD_RESOLVE: resolveTo('llm.example.com', ['10.0.0.9']) },
      GIT,
    );
    expect(r.exitCode).toBe(80);
    expect(r.stdout).toContain('agentdesk: agent address refused (not a public address)');
    expect(r.calls.some((c) => c.cmd === 'tmux')).toBe(false);
    expect(r.calls.some((c) => c.cmd === 'git')).toBe(false);
    expect(r.stdout.join('\n')).not.toContain('10.0.0.9');
  });

  it('starts as before when the name resolves to a public address', async () => {
    const r = await runEntrypoint(
      {
        ANTHROPIC_BASE_URL: 'https://llm.example.com/v1',
        AGENTDESK_GUARD_RESOLVE: resolveTo('llm.example.com', ['93.184.216.34']),
      },
      GIT,
    );
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('agentdesk: session started');
  });

  it('refuses a private address on a resumed run too', async () => {
    const r = await runEntrypoint({ ANTHROPIC_BASE_URL: 'https://169.254.169.254/v1', RUN_MODE: 'resume' }, GIT);
    expect(r.exitCode).toBe(80);
    expect(r.calls.some((c) => c.cmd === 'tmux')).toBe(false);
  });

  it('with the credential proxy, checks the address the proxy forwards to, not the loopback one', async () => {
    const proxy = createServer((socket) => socket.end());
    const port = await new Promise<number>((resolve) =>
      proxy.listen(0, '127.0.0.1', () => resolve((proxy.address() as AddressInfo).port)),
    );
    try {
      const base = { ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, AGENTDESK_CREDENTIAL_PROXY_PORT: String(port) };
      const ok = await runEntrypoint(
        {
          ...base,
          AGENTDESK_AGENT_ENDPOINT: 'https://llm.example.com/v1',
          AGENTDESK_GUARD_RESOLVE: resolveTo('llm.example.com', ['93.184.216.34']),
        },
        GIT,
      );
      expect(ok.exitCode).toBe(0);
      expect(ok.stdout.join('\n')).toContain('endpoint https://llm.example.com');
      const plain = await runEntrypoint(base, GIT);
      expect(plain.exitCode).toBe(0);
      expect(plain.stdout.join('\n')).toContain('endpoint default');
      const refused = await runEntrypoint({ ...base, AGENTDESK_AGENT_ENDPOINT: 'https://10.0.0.1/v1' }, GIT);
      expect(refused.exitCode).toBe(80);
    } finally {
      await new Promise((r) => proxy.close(r));
    }
  });

  it('does not check a setup test pod, where no agent runs', async () => {
    const r = await runEntrypoint({ ANTHROPIC_BASE_URL: 'https://10.0.0.1/v1', RUN_MODE: 'setup_test' }, GIT);
    expect(r.exitCode).not.toBe(80);
  });

  it('never prints the credential in the address', async () => {
    const r = await runEntrypoint({ ANTHROPIC_BASE_URL: 'https://user:s3cret@10.0.0.1/v1' }, GIT);
    expect(r.exitCode).toBe(80);
    expect(r.stdout.join('\n')).not.toContain('s3cret');
  });

  it('starts when no custom address is set', async () => {
    const r = await runEntrypoint({}, GIT);
    expect(r.exitCode).toBe(0);
  });
});
