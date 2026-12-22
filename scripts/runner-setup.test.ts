import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const script = readFileSync(join(import.meta.dirname, 'runner-setup.sh'), 'utf8');

/** Runs the script's `fetch` function with a fake curl that records its arguments. */
function curlArgs(url: string): string[] {
  const fetchFn = /^fetch\(\) \{\n[\s\S]*?\n\}\n/m.exec(script)?.[0];
  if (!fetchFn) throw new Error('runner-setup.sh has no fetch function');
  const dir = mkdtempSync(join(tmpdir(), 'runner-setup-'));
  writeFileSync(join(dir, 'curl'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$ARGS_FILE"\n');
  writeFileSync(join(dir, 'sha256sum'), '#!/bin/sh\necho "pin  file"\n');
  for (const tool of ['curl', 'sha256sum']) chmodSync(join(dir, tool), 0o755);
  const argsFile = join(dir, 'args');
  execFileSync('bash', ['-c', `set -euo pipefail\nwork="$1"\n${fetchFn}fetch "$2" pin out`, 'bash', dir, url], {
    env: { PATH: `${dir}:${process.env.PATH}`, ARGS_FILE: argsFile },
  });
  return readFileSync(argsFile, 'utf8').trim().split('\n');
}

describe('runner-setup downloads', () => {
  // A run pod's credential broker lets github.com reach only the run's own repository, so a public download sent
  // through it is refused with 403.
  it('reaches github.com directly, not through the proxy', () => {
    const args = curlArgs('https://github.com/BurntSushi/ripgrep/releases/download/1/rg.tar.gz');
    expect(args[args.indexOf('--noproxy') + 1]).toBe('github.com');
  });
});
