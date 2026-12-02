import { describe, expect, it, vi } from 'vitest';
import { GateAllocationClient } from '../src/resources/gate-allocation.client';

type TemporalArg = ConstructorParameters<typeof GateAllocationClient>[0];
type LoggerArg = ConstructorParameters<typeof GateAllocationClient>[1];

const limit = { guaranteed: 0, maximum: 1 };
const input = { orgId: 'o1', projectId: 'p1', limits: { cpu: limit, memory: limit }, version: 7 };

function setup(signalWithStart: ReturnType<typeof vi.fn>) {
  const warn = vi.fn();
  // The client only touches `workflow.signalWithStart` and `logger.warn`; the fake is cast to the injected types.
  const temporal = { workflow: { signalWithStart } } as unknown as TemporalArg;
  const logger = { warn } as unknown as LoggerArg;
  return { client: new GateAllocationClient(temporal, logger), warn };
}

describe('GateAllocationClient.send', () => {
  it('sends the version in the signal', async () => {
    const signalWithStart = vi.fn().mockResolvedValue(undefined);
    await setup(signalWithStart).client.send(input);
    expect(signalWithStart).toHaveBeenCalledTimes(1);
    expect(signalWithStart.mock.calls[0]?.[1]).toMatchObject({ signalArgs: [input] });
  });

  it('retries a failed send and stops at the first success', async () => {
    const signalWithStart = vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue(undefined);
    const { client, warn } = setup(signalWithStart);
    await client.send(input);
    expect(signalWithStart).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it('logs and does not throw after the last attempt fails', async () => {
    const signalWithStart = vi.fn().mockRejectedValue(new Error('down'));
    const { client, warn } = setup(signalWithStart);
    await expect(client.send(input)).resolves.toBeUndefined();
    expect(signalWithStart).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
