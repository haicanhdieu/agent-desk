import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '..');
const manifests = execFileSync('git', ['ls-files', 'package.json', '*/package.json'], { cwd: root, encoding: 'utf8' })
  .trim()
  .split('\n');

describe('typecheck compiler', () => {
  // TypeScript 6 stays installed for typescript-eslint, and both packages ship a `tsc` command.
  // Version 6 needs more heap for the web app and the API than a run pod has.
  it('every typecheck script names the TypeScript 7 compiler by path', () => {
    const wrong = manifests.flatMap((file) => {
      const { scripts } = JSON.parse(readFileSync(resolve(root, file), 'utf8')) as {
        scripts?: Record<string, string>;
      };
      const script = scripts?.['typecheck'];
      if (script === undefined) return [];
      const compiler = relative(dirname(resolve(root, file)), resolve(root, 'node_modules/typescript7/bin/tsc'));
      const calls = script.split('&&').filter((call) => /\btsc\b/.test(call));
      return calls.every((call) => call.includes(`node ${compiler} `)) ? [] : [`${file}: ${script}`];
    });
    expect(wrong).toEqual([]);
  });
});
