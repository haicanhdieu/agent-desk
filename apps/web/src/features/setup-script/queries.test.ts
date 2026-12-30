import type { SetupTestDto } from '@agentdesk/contracts';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api';
import { setupQueries } from './queries';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('latest setup test of one agent kind', () => {
  it('is polled while the test is running and no more once it ended', async () => {
    vi.useFakeTimers();
    // Only `endedAt` decides whether the read is polled.
    const running = { endedAt: null } as SetupTestDto;
    const ended = { endedAt: '2026-01-01T00:00:00.000Z' } as SetupTestDto;
    const read = vi.spyOn(api.setupTests, 'latest').mockResolvedValue(running);
    const client = new QueryClient();
    const stop = new QueryObserver(client, setupQueries.latestOfKind('alice', 'p1', 'claude')).subscribe(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);

    read.mockResolvedValue(ended);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(read).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(2);
    stop();
    client.clear();
  });
});
