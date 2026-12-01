import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';
import { Worker } from '@temporalio/worker';

const workflowsPath = fileURLToPath(new URL('../src/workflows/index.ts', import.meta.url));
const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}-history.json`, import.meta.url));

describe('ResourceGateWorkflow replay', () => {
  it('a history recorded before the gate re-read the platform total replays without nondeterminism', async () => {
    // `resource-gate-pool-unset` was recorded from the gate before `gate-reads-pool`: pool unset, one run queued as
    // `pool_unset`, no timer and no activity. Scheduling a poll on replay is a non-determinism error.
    const json: unknown = JSON.parse(await readFile(fixture('resource-gate-pool-unset'), 'utf8'));
    await Worker.runReplayHistory({ workflowsPath }, json, 'fixture-resource-gate-pool-unset');
  });
});
