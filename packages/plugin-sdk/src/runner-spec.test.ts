import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentManifestSchema } from './agent';
import { AgentRunnerSpec } from './runner-spec';
import { CONTRACT_VERSION } from './version';
import { checkAgentRunnerDir } from './testkit';

const SHA = 'a'.repeat(64);

const validSpec = {
  install: { package: '@vendor/cli', version: '1.2.3', sha256: SHA, bin: 'vendor' },
  managedConfigs: [{ file: 'managed.json', target: '/etc/vendor/managed.json' }],
  scripts: {
    hook: 'hook.mjs',
    transcript: 'transcript.mjs',
    commands: 'commands.mjs',
    prepare: 'prepare.mjs',
    activity: 'activity.mjs',
  },
};

const wireLine = (id: string, seq: number): string =>
  JSON.stringify({ v: 1, ops: [{ kind: 'task', id, status: 'running', seq }] });

const stateWriter = (out: string): string => `
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
const dir = process.env.AGENTDESK_STATE_DIR;
mkdirSync(dir, { recursive: true });
const file = join(dir, 'seq');
const n = existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0;
let input = '';
for await (const c of process.stdin) input += c;
${out}
`;

const GOOD_FILES: Record<string, string> = {
  'managed.json': '{}',
  'transcript.mjs': '',
  'commands.mjs': '',
  'prepare.mjs': '',
  'hook.mjs': 'process.exit(0);',
  // Emits one op per distinct payload, seq from persisted state, nothing on a replayed payload.
  'activity.mjs': stateWriter(`
const seen = join(dir, 'seen');
const ids = existsSync(seen) ? readFileSync(seen, 'utf8').split('\\n') : [];
const id = 't' + Buffer.from(input).toString('hex').slice(0, 8);
if (!ids.includes(id)) {
  writeFileSync(seen, [...ids, id].join('\\n'));
  writeFileSync(file, String(n + 1));
  console.log(JSON.stringify({ v: 1, ops: [{ kind: 'task', id, status: 'running', seq: n }] }));
}
`),
};

const dirs: string[] = [];
function makeDir(files: Record<string, string>, spec: unknown = validSpec): string {
  const dir = mkdtempSync(join(tmpdir(), 'runner-spec-'));
  dirs.push(dir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'runner.json'), JSON.stringify(spec));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return dir;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('AgentRunnerSpec', () => {
  it('parses a valid spec', () => {
    expect(AgentRunnerSpec.safeParse(validSpec).success).toBe(true);
  });

  it('accepts a spec without the optional scripts and sha256', () => {
    const { activity: _a, ...scripts } = validSpec.scripts;
    const { sha256: _s, ...install } = validSpec.install;
    expect(AgentRunnerSpec.safeParse({ ...validSpec, install, scripts }).success).toBe(true);
  });

  it('rejects a spec without scripts.hook', () => {
    const { hook: _h, ...scripts } = validSpec.scripts;
    expect(AgentRunnerSpec.safeParse({ ...validSpec, scripts }).success).toBe(false);
  });

  it('rejects a sha256 that is not 64 hex characters', () => {
    for (const sha256 of ['abc', 'g'.repeat(64), 'a'.repeat(63)]) {
      expect(AgentRunnerSpec.safeParse({ ...validSpec, install: { ...validSpec.install, sha256 } }).success).toBe(
        false,
      );
    }
  });

  it('accepts an install verify list of relative paths with a sha256', () => {
    const verify = [{ path: 'lib/node_modules/@vendor/cli/bin/vendor', sha256: SHA }];
    expect(AgentRunnerSpec.safeParse({ ...validSpec, install: { ...validSpec.install, verify } }).success).toBe(true);
  });

  it('rejects an install verify entry with an absolute or climbing path or a bad sha256', () => {
    for (const entry of [
      { path: '/usr/bin/vendor', sha256: SHA },
      { path: '../vendor', sha256: SHA },
      { path: 'bin/vendor', sha256: 'abc' },
    ]) {
      const install = { ...validSpec.install, verify: [entry] };
      expect(AgentRunnerSpec.safeParse({ ...validSpec, install }).success).toBe(false);
    }
  });

  it('rejects a script path that leaves the runner dir', () => {
    for (const hook of ['../hook.mjs', '/etc/hook.mjs']) {
      expect(AgentRunnerSpec.safeParse({ ...validSpec, scripts: { ...validSpec.scripts, hook } }).success).toBe(false);
    }
  });
});

describe('AgentManifest runner fields', () => {
  const base = {
    id: 'vendor',
    contractVersion: CONTRACT_VERSION,
    displayName: 'Vendor',
    logo: 'vendor',
    capabilities: {
      label: 'Vendor',
      credentialTypes: [{ type: 'api_key', label: 'API key', valueLabel: 'API key', help: 'Billed.' }],
      baseUrl: null,
      modelHelp: 'Typed.',
      supportsMaxTurns: false,
      credentialOptional: false,
      modelOptional: false,
      builtinModels: [],
      effortLevels: [],
    },
    secretShapes: [],
    skillFolder: '.vendor/skills',
    reservedEnvPrefixes: ['VENDOR_'],
  };

  it('accepts skillFolder, reservedEnvPrefixes and the optional terminal and agentPlugins hints', () => {
    expect(AgentManifestSchema.safeParse(base).success).toBe(true);
    const full = {
      ...base,
      terminal: { themeRemap: 'dark' },
      agentPlugins: { settingsPath: '.vendor/settings.json' },
    };
    expect(AgentManifestSchema.safeParse(full).success).toBe(true);
  });

  it('accepts pluginConfigPaths, with or without a settings file the host previews', () => {
    const pluginConfigPaths = ['.vendor/config.toml', 'vendor.json'];
    expect(AgentManifestSchema.parse({ ...base, pluginConfigPaths }).pluginConfigPaths).toStrictEqual(
      pluginConfigPaths,
    );
    const agentPlugins = { settingsPath: '.vendor/settings.json' };
    expect(AgentManifestSchema.safeParse({ ...base, agentPlugins, pluginConfigPaths }).success).toBe(true);
  });

  it('rejects empty pluginConfigPaths and agentPlugins without a settingsPath', () => {
    for (const over of [{ pluginConfigPaths: [] }, { pluginConfigPaths: [''] }, { agentPlugins: {} }]) {
      expect(AgentManifestSchema.safeParse({ ...base, ...over }).success).toBe(false);
    }
  });

  it('requires skillFolder and reservedEnvPrefixes', () => {
    const { skillFolder: _s, ...noFolder } = base;
    const { reservedEnvPrefixes: _r, ...noPrefixes } = base;
    expect(AgentManifestSchema.safeParse(noFolder).success).toBe(false);
    expect(AgentManifestSchema.safeParse(noPrefixes).success).toBe(false);
  });
});

describe('checkAgentRunnerDir', () => {
  it('passes a sample plugin dir', () => {
    expect(checkAgentRunnerDir({ runnerDir: makeDir(GOOD_FILES) })).toEqual([]);
  });

  it('fails when a file the spec names is missing', () => {
    const { 'transcript.mjs': _t, ...files } = GOOD_FILES;
    const problems = checkAgentRunnerDir({ runnerDir: makeDir(files) });
    expect(problems.some((p) => p.includes('transcript.mjs'))).toBe(true);
  });

  it('fails when runner.json does not match the schema', () => {
    const problems = checkAgentRunnerDir({ runnerDir: makeDir(GOOD_FILES, { ...validSpec, scripts: {} }) });
    expect(problems.some((p) => p.includes('runner.json'))).toBe(true);
  });

  it('fails when a malformed hook payload makes the hook exit non-zero', () => {
    const problems = checkAgentRunnerDir({
      runnerDir: makeDir({ ...GOOD_FILES, 'hook.mjs': 'process.exit(1);' }),
    });
    expect(problems.some((p) => p.includes('hook') && p.includes('exit'))).toBe(true);
  });

  it('fails when a wire line does not parse', () => {
    const bad = stateWriter(`console.log('not json');`);
    const problems = checkAgentRunnerDir({ runnerDir: makeDir({ ...GOOD_FILES, 'activity.mjs': bad }) });
    expect(problems.some((p) => p.includes('wire line'))).toBe(true);
  });

  it('fails when seq goes backwards', () => {
    const body = stateWriter(
      `console.log(${JSON.stringify(wireLine('a', 5))}); console.log(${JSON.stringify(wireLine('b', 2))});`,
    );
    const problems = checkAgentRunnerDir({ runnerDir: makeDir({ ...GOOD_FILES, 'activity.mjs': body }) });
    expect(problems.some((p) => p.includes('seq'))).toBe(true);
  });

  it('fails when a replayed payload emits a new id', () => {
    const body = stateWriter(
      `console.log(${JSON.stringify(wireLine('x', 0))}.replace('"x"', '"x' + process.hrtime.bigint() + '"'));`,
    );
    const problems = checkAgentRunnerDir({ runnerDir: makeDir({ ...GOOD_FILES, 'activity.mjs': body }) });
    expect(problems.some((p) => p.includes('replay'))).toBe(true);
  });

  it('fails when a script writes state outside AGENTDESK_STATE_DIR', () => {
    const body = stateWriter(`writeFileSync('stray.txt', 'x');`);
    const problems = checkAgentRunnerDir({ runnerDir: makeDir({ ...GOOD_FILES, 'activity.mjs': body }) });
    expect(problems.some((p) => p.includes('outside'))).toBe(true);
  });

  it('skips the activity checks while scripts.activity is absent', () => {
    const { activity: _a, ...scripts } = validSpec.scripts;
    const { 'activity.mjs': _f, ...files } = GOOD_FILES;
    expect(checkAgentRunnerDir({ runnerDir: makeDir(files, { ...validSpec, scripts }) })).toEqual([]);
  });
});
