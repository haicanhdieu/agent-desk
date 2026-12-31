import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const dockerfile = join(import.meta.dirname, '..', 'Dockerfile');

describe('runner Dockerfile', () => {
  it('installs gh from the official GitHub CLI apt repo, not Debian (Debian ships 2.23, which has no `gh project`)', async () => {
    const text = await readFile(dockerfile, 'utf8');
    const baseInstall = text.split('\n').find((l) => l.includes('apt-get install') && l.includes('git'));
    expect(baseInstall).toBeDefined();
    expect(baseInstall).not.toMatch(/\bgh\b/);
    expect(text).toContain('cli.github.com/packages');
    expect(text).toMatch(/apt-get install -y --no-install-recommends "?gh=/);
  });

  it('pins gh to an exact version and verifies the apt keyring against a committed sha256', async () => {
    const text = await readFile(dockerfile, 'utf8');
    expect(text).toMatch(/^ARG GH_VERSION=\d+\.\d+\.\d+$/m);
    expect(text).toContain('gh=${GH_VERSION}');
    const keyring = /echo "([0-9a-f]{64}) {2}\/etc\/apt\/keyrings\/githubcli-archive-keyring\.gpg" \| sha256sum -c -/;
    expect(text).toMatch(keyring);
    // the check must run after the download and before the apt source trusts the keyring
    expect(text.indexOf('sha256sum -c -')).toBeGreaterThan(text.indexOf('githubcli-archive-keyring.gpg -o'));
    expect(text.indexOf('sha256sum -c -')).toBeLessThan(text.indexOf('github-cli.list'));
  });

  it('never glues two absolute paths together in a RUN step (R1-1)', async () => {
    const text = (await readFile(dockerfile, 'utf8')).replace(/\\\n/g, ' ');
    expect(text).not.toMatch(/\.[a-z]{2,4}\/(usr|etc|home|run)\//);
  });

  it('the image has no wrapper', async () => {
    const text = await readFile(dockerfile, 'utf8');
    for (const name of ['gh', 'agentdesk-tool']) {
      expect(existsSync(join(import.meta.dirname, '..', 'bin', name)), name).toBe(false);
      expect(text).not.toMatch(new RegExp(`bin/${name}(?![\\w-])`));
    }
    expect(text).toContain('COPY install-tools.mjs /usr/local/lib/agentdesk/install-tools.mjs');
    expect(text).toContain('COPY shell/token-env.sh /usr/local/lib/agentdesk/shell/token-env.sh');
  });

  it('ships the gateway and the locked room, room.sh executable (ADR 0107)', async () => {
    const joined = (await readFile(dockerfile, 'utf8')).replace(/\\\n/g, ' ');
    for (const [from, to] of [
      ['gateway.mjs', '/usr/local/lib/agentdesk/gateway.mjs'],
      ['room.sh', '/usr/local/bin/room.sh'],
      ['room-relay.pl', '/usr/local/lib/agentdesk/room-relay.pl'],
      ['seccomp/room.json', '/usr/local/share/agentdesk/seccomp/room.json'],
    ]) {
      expect(joined).toContain(`COPY ${from} ${to}\n`);
    }
    const executable = /chmod 0755 [^&\n]*/.exec(joined)?.[0] ?? '';
    expect(executable).toContain('/usr/local/bin/room.sh');
    const readable = /chmod 0644 [^&\n]*/.exec(joined)?.[0] ?? '';
    for (const file of ['gateway.mjs', 'room-relay.pl', 'seccomp/room.json']) expect(readable).toContain(file);
  });

  it('installs nothing new with apt-get: Perl and util-linux come with the base image', async () => {
    const joined = (await readFile(dockerfile, 'utf8')).replace(/\\\n/g, ' ');
    const installed = [...joined.matchAll(/apt-get install -y --no-install-recommends ([^&\n]+)/g)].flatMap((m) =>
      (m[1] ?? '').trim().split(/\s+/),
    );
    expect(installed).toEqual(['git', 'tmux', 'ca-certificates', 'curl', 'openssh-client', '"gh=${GH_VERSION}"']);
    expect(joined.match(/apt-get install/g)).toHaveLength(2);
  });

  it('token env: the image sources token-env.sh from login and interactive shells', async () => {
    const joined = (await readFile(dockerfile, 'utf8')).replace(/\\\n/g, ' ');
    const installed = '/usr/local/lib/agentdesk/shell/token-env.sh';
    expect(joined).toContain(`COPY shell/token-env.sh ${installed}`);
    expect(joined).toContain(`ln -s ${installed} /etc/profile.d/agentdesk-token-env.sh`);
    expect(joined).toContain(`'. ${installed}' >> /etc/bash.bashrc`);
  });

  it('copies the baked home into a skeleton folder owned by 10001, and ships the agent files', async () => {
    const text = await readFile(dockerfile, 'utf8');
    expect(text).toContain('/usr/local/share/agentdesk/home-skel');
    expect(text).toMatch(/chown -R 10001:10001[^\n]*\/usr\/local\/share\/agentdesk\/home-skel/);
    expect(text).toContain('COPY agents/ /usr/local/lib/agentdesk/agents/');
  });

  it('ships agentdesk-attach, -detach, -end and -session executable on PATH, with a /run/agentdesk fallback owned by 10001', async () => {
    const text = await readFile(dockerfile, 'utf8');
    // Join the shell line continuations so each RUN is one line.
    const joined = text.replace(/\\\n/g, ' ');
    const chmod = joined.split('\n').find((l) => l.includes('chmod 0755')) ?? '';
    for (const name of ['agentdesk-attach', 'agentdesk-detach', 'agentdesk-end', 'agentdesk-session']) {
      expect(text).toContain(`COPY bin/${name} /usr/local/lib/agentdesk/bin/${name}`);
      expect(chmod).toContain(`/usr/local/lib/agentdesk/bin/${name}`);
    }
    expect(joined).toMatch(/mkdir -p [^\n]*\/run\/agentdesk[^\n]*chown[^\n]*10001:10001[^\n]*\/run\/agentdesk/);
  });
});

describe('runner Dockerfile agent CLIs (BR-52)', () => {
  const copilotSpike = () =>
    JSON.parse(
      readFileSync(join(pluginsDir, 'github-copilot-cli-agent', 'test', 'fixtures', 'spike.json'), 'utf8'),
    ) as {
      pin: {
        package: string;
        version: string;
        sha256: string;
        licence: string[];
        linuxArm64: { binaryPath: string; binarySha256: string };
      };
    };
  const read = async () => readFile(dockerfile, 'utf8');
  const joined = async () => (await read()).replace(/\\\n/g, ' ');
  const pluginsDir = join(import.meta.dirname, '..', '..', '..', 'plugins');
  const runnerJsons = () =>
    readdirSync(pluginsDir)
      .filter((n) => /^[a-z][a-z0-9-]*-agent$/.test(n) && existsSync(join(pluginsDir, n, 'runner', 'runner.json')))
      .map((n) => ({
        id: n.replace(/-agent$/, ''),
        spec: JSON.parse(readFileSync(join(pluginsDir, n, 'runner', 'runner.json'), 'utf8')) as {
          install: {
            package: string;
            version: string;
            sha256?: string;
            verify?: { path: string; sha256: string }[];
          };
          managedConfigs: { file: string; target: string }[];
        },
      }));

  it('installs the agent CLIs from the plugin runner.json files with install-agents.mjs, not from ARG pins', async () => {
    const text = await read();
    const j = await joined();
    expect(text).toContain('COPY install-agents.mjs ');
    expect(text).toMatch(/COPY plugins\/ /);
    expect(j).toMatch(/RUN [^\n]*node [^\n]*install-agents\.mjs [^\n]*plugins /);
    expect(text).not.toMatch(/^ARG (CLAUDE_CODE|CODEX|OPENCODE)_/m);
    for (const { spec } of runnerJsons()) expect(text).not.toContain(spec.install.package);
  });

  it('every plugin runner.json pins an exact CLI version (drift)', () => {
    const all = runnerJsons();
    expect(all.map((a) => a.id).sort()).toEqual(['claude', 'codex', 'gemini-cli', 'github-copilot-cli', 'opencode']);
    for (const { spec } of all) expect(spec.install.version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('uses no latest, tag or range for the agent CLIs, no opencode-ai and nothing of Antigravity', async () => {
    const text = await read();
    for (const m of text.matchAll(/npm install[^\n]*/g)) {
      expect(m[0]).not.toMatch(/@latest|@next|@\^|@~|@\*/);
    }
    expect(text).not.toMatch(/opencode-ai/);
    expect(text).not.toMatch(/antigravity/i);
  });

  it('lays each plugin runner dir out as agents/<id>/ and sets modes in one loop', async () => {
    const text = await read();
    const j = await joined();
    expect(text).toContain('COPY agents/ /usr/local/lib/agentdesk/agents/');
    expect(text).not.toMatch(/^COPY agents\/(claude|codex|opencode)\//m);
    expect(j).toContain('/usr/local/lib/agentdesk/agents/');
    expect(j).toMatch(/find \/usr\/local\/lib\/agentdesk\/agents[^\n]*chmod/);
  });

  it('copies each runner.json managed config to its target, and the targets are the ones the CLIs read', async () => {
    const j = await joined();
    expect(j).toContain('managedConfigs');
    const targets = Object.fromEntries(runnerJsons().map((a) => [a.id, a.spec.managedConfigs.map((m) => m.target)]));
    expect(targets).toEqual({
      claude: ['/etc/claude-code/managed-settings.json'],
      codex: ['/etc/codex/requirements.toml'],
      'gemini-cli': [
        '/etc/gemini-cli/settings.json',
        '/etc/gemini-cli/settings.vertex.json',
        '/etc/gemini-cli/settings.file.json',
      ],
      'github-copilot-cli': ['/etc/github-copilot/policy.d/agentdesk.json'],
      opencode: ['/etc/opencode/opencode.json'],
    });
  });

  it('sets the mode of every managed config in the copy loop, and names none in a later chmod', async () => {
    const j = await joined();
    expect(j).toMatch(
      /fs\.copyFileSync\(path\.join\(dir, c\.file\), c\.target\);\s+fs\.chmodSync\(c\.target, 0o644\);/,
    );
    for (const chmod of j.matchAll(/chmod 0[0-7]{3} [^&\n]*/g)) expect(chmod[0]).not.toContain('/etc/');
  });

  it('verifies the linux-arm64 Copilot binary the spike recorded', () => {
    const copilot = runnerJsons().find((a) => a.id === 'github-copilot-cli')?.spec.install;
    const { pin } = copilotSpike();
    expect(copilot).toMatchObject({ package: pin.package, version: pin.version, sha256: pin.sha256 });
    expect(copilot?.verify).toEqual([{ path: pin.linuxArm64.binaryPath, sha256: pin.linuxArm64.binarySha256 }]);
  });

  it("removes nothing above the Copilot package's licence texts", async () => {
    const j = await joined();
    const copilot = runnerJsons().find((a) => a.id === 'github-copilot-cli')?.spec.install;
    const removed = [...j.matchAll(/\brm (?:-[a-zA-Z]+ )+([^&;|\n]+)/g)].flatMap((m) =>
      (m[1] ?? '').trim().split(/\s+/),
    );
    expect(removed.length).toBeGreaterThan(0);
    for (const licence of copilotSpike().pin.licence) {
      expect(licence.startsWith(`lib/node_modules/${copilot?.package}/`)).toBe(true);
      for (const target of removed) {
        expect(`/usr/local/${licence}`.startsWith(target.replace(/[*/]+$/, '')), target).toBe(false);
      }
    }
    expect(j).not.toMatch(/-delete|LICEN[CS]E/);
  });
});
