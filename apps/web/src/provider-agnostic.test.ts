import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The connection and webhook UI must name no provider: provider facts come from
// the provider DTO. The scope is only these files; sign-in, profile,
// providerLogos, icons and the SCM picker name providers today for logos and
// auth, and widening this guard is a later change.
const PROVIDER_NAMES = ['trello', 'github', 'gitlab', 'jira', 'linear', 'slack', 'bitbucket'];
const PROVIDER_WORD = new RegExp(`(?<![a-z0-9])(${PROVIDER_NAMES.join('|')})(?![a-z0-9])`, 'i');

function providerNamesIn(text: string): string[] {
  const found: string[] = [];
  for (const [index, line] of text.split('\n').entries()) {
    const hit = PROVIDER_WORD.exec(line);
    if (hit) found.push(`line ${index + 1}: ${hit[1]}`);
  }
  return found;
}

const srcDir = dirname(fileURLToPath(import.meta.url));
const COMPONENTS = [
  'WebhookConfigDialog',
  'ConnectPane',
  'ConnectionList',
  'ConnectorPicker',
  'DisconnectDialog',
  'CopyValue',
];
const SOURCE_FILE = /\.(tsx?|module\.css)$/;
const NOT_GUARDED = /\.(test|stories)\.tsx?$/;

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      return name === '__snapshots__' ? [] : filesUnder(path);
    }
    return [path];
  });
}

function guardedFiles(): string[] {
  const componentFiles = readdirSync(join(srcDir, 'components'))
    .filter((name) => COMPONENTS.some((c) => name === `${c}.tsx` || name === `${c}.module.css`))
    .map((name) => join(srcDir, 'components', name));
  const feature = filesUnder(join(srcDir, 'features', 'connections'));
  const route = [join(srcDir, 'app', 'routes', 'o.$org.p.$project.desk.connections.tsx')];
  return [...componentFiles, ...feature, ...route].filter((path) => SOURCE_FILE.test(path) && !NOT_GUARDED.test(path));
}

describe('provider-agnostic matcher', () => {
  it('finds a provider name, case-insensitively, in code and comments', () => {
    expect(providerNamesIn('const label = "Trello board";')).toHaveLength(1);
    expect(providerNamesIn('// see GitHub docs')).toHaveLength(1);
    expect(providerNamesIn('.jira { color: red }')).toHaveLength(1);
  });

  it('passes text that names no provider', () => {
    expect(providerNamesIn('const label = provider.displayName;')).toEqual([]);
    expect(providerNamesIn('// webhook url from the provider DTO')).toEqual([]);
  });
});

describe('connection and webhook UI names no provider', () => {
  it('guards the expected files', () => {
    const names = guardedFiles().map((p) => p.slice(srcDir.length + 1));
    expect(names).toEqual(
      expect.arrayContaining([
        'components/WebhookConfigDialog.tsx',
        'components/ConnectPane.tsx',
        'components/ConnectionList.tsx',
        'components/ConnectorPicker.tsx',
        'components/DisconnectDialog.tsx',
        'components/CopyValue.tsx',
        'features/connections/mutations.ts',
        'app/routes/o.$org.p.$project.desk.connections.tsx',
      ]),
    );
    expect(names.some((n) => /\.(test|stories)\./.test(n))).toBe(false);
  });

  it.each(guardedFiles().map((p) => [p.slice(srcDir.length + 1), p] as const))('%s', (_name, path) => {
    expect(providerNamesIn(readFileSync(path, 'utf8'))).toEqual([]);
  });
});
