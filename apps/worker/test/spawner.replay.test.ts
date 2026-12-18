import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Worker } from '@temporalio/worker';

const workflowsPath = fileURLToPath(new URL('../src/workflows/index.ts', import.meta.url));
const history = fileURLToPath(new URL('./fixtures/spawner-fire-history.json', import.meta.url));

describe('SpawnerFireWorkflow replay', () => {
  it('replays a recorded history without nondeterminism (BR-27)', async () => {
    const json: unknown = JSON.parse(await readFile(history, 'utf8'));
    await expect(Worker.runReplayHistory({ workflowsPath }, json, 'fixture-spawner-fire')).resolves.toBeUndefined();
  });
});
