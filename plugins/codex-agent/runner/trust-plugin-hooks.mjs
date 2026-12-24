// Trusts the hooks of the installed Codex plugins, so the TUI does not stop at its "Hooks need review" screen, which no
// hook reports. Codex skips that screen for a hook whose current hash is stored in the user config, so the runner stores
// it through `codex app-server` (Codex writes its own TOML). Only hooks whose source is a plugin are trusted: a hook the
// repo ships itself stays untrusted, and the managed status hooks need no trust. `--dangerously-bypass-hook-trust` would
// trust every hook, so it is not used.
import { pathToFileURL } from 'node:url';
import { withAppServer } from './select-plugins.mjs';

/** @param {string} repoDir */
async function trustPluginHooks(repoDir) {
  await withAppServer([], repoDir, async (request) => {
    // Untrusted plugin text: keys and hashes only go back to Codex as JSON values.
    const listed = /** @type {{ data: { hooks: { source: string; key: string; currentHash: string }[] }[] }} */ (
      await request('hooks/list', { cwds: [repoDir] })
    );
    const hooks = listed.data.flatMap((entry) => entry.hooks).filter((hook) => hook.source === 'plugin');
    if (hooks.length === 0) return;
    const value = Object.fromEntries(hooks.map((hook) => [hook.key, { trusted_hash: hook.currentHash }]));
    await request('config/batchWrite', { edits: [{ keyPath: 'hooks.state', mergeStrategy: 'upsert', value }] });
  });
}

const repoDir = process.argv[2];
if (repoDir && process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  trustPluginHooks(repoDir).catch(() => {
    process.exitCode = 1;
  });
}
