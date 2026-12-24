// AC15 (#677): after a resume, the plugins installed on the fresh start still load. A resume installs nothing, so what
// each CLI keeps under HOME (on the run volume) must come through the resumed pod's start unchanged.
import { mkdtempSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { runEntrypoint } from './harness';

type Agent = {
  agent: string;
  repo: Record<string, string>;
  env: Record<string, string>;
  installed: string;
  resumeCommand: RegExp;
  store: Record<string, string>;
};

const AGENTS: Agent[] = [
  {
    agent: 'claude',
    repo: { '.claude/settings.json': JSON.stringify({ enabledPlugins: { 'p@anthropic-plugin-directory': true } }) },
    env: {},
    installed: 'agentdesk: plugin installed p@anthropic-plugin-directory',
    resumeCommand: /exec claude .*--continue/,
    // Where the real CLI records an installed plugin (checked on the pinned releases).
    store: {
      '.claude/plugins/installed_plugins.json': '{"plugins":{"p@anthropic-plugin-directory":[]}}',
      '.claude/plugins/cache/anthropic-plugin-directory/p/1.0.0/.claude-plugin/plugin.json': '{"name":"p"}',
    },
  },
  {
    agent: 'codex',
    repo: { '.codex/config.toml': '# read by the CLI, not by the runner' },
    env: { STUB_CODEX_PROJECT: JSON.stringify({ plugins: { 'p@acme': {} } }) },
    installed: 'agentdesk: plugin installed p@acme',
    resumeCommand: /exec codex resume --last/,
    store: {
      '.codex/config.toml': '[plugins."p@acme"]\nenabled = true\n',
      '.codex/plugins/cache/acme/p/1.0.0/.codex-plugin/plugin.json': '{"name":"p"}',
    },
  },
  {
    agent: 'opencode',
    repo: { 'opencode.json': '{"plugins":["p"]}' },
    env: {},
    installed: 'agentdesk: plugin installed p',
    resumeCommand: /exec opencode .*--continue/,
    store: { '.cache/opencode/npm/p/1/package.json': '{"name":"p"}' },
  },
];

describe('plugins after a resume', () => {
  it.each(AGENTS)(
    '$agent keeps what the fresh start installed and installs nothing again',
    async ({ agent, repo, env, installed, resumeCommand, store }) => {
      const home = mkdtempSync(join(tmpdir(), 'resume-plugins-'));
      const repoDir = join(home, 'repo');
      const fullEnv = {
        AGENT: agent,
        HOME: home,
        AGENTDESK_REPO_DIR: repoDir,
        STUB_OPENCODE_CONFIG: JSON.stringify([
          { type: 'document', path: join(repoDir, 'opencode.json'), info: { plugins: ['p'] } },
        ]),
        ...env,
      };
      const fresh = await runEntrypoint(fullEnv, { '.git/HEAD': 'ref: refs/heads/main', ...repo });
      expect(fresh.stdout).toContain(installed);
      // The stub CLIs store nothing, so the test puts it there.
      for (const [path, content] of Object.entries(store)) {
        await mkdir(dirname(join(home, path)), { recursive: true });
        await writeFile(join(home, path), content);
      }

      const resumed = await runEntrypoint({ ...fullEnv, RUN_MODE: 'resume' }, {});

      expect(resumed.exitCode).toBe(0);
      expect(resumed.stdout).toContain('agentdesk: session resumed');
      expect(resumed.stdout.filter((l) => l.startsWith('agentdesk: plugin'))).toEqual([]);
      expect(resumed.calls.filter((c) => c.argv.includes('plugin'))).toEqual([]);
      const session = resumed.calls.find((c) => c.cmd === 'tmux' && c.argv.includes('new-session'));
      expect(session?.argv.at(-1)).toMatch(resumeCommand);
      for (const [path, content] of Object.entries(store)) {
        expect(await readFile(join(home, path), 'utf8')).toBe(content);
      }
    },
    30_000,
  );
});
