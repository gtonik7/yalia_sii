import { OutboxDrainCron } from './outbox-drain.cron';
import type { OutboxRecord } from './domain-event.types';

describe('OutboxDrainCron', () => {
  it('publishes an event only once when marking it drained fails', async () => {
    const item: OutboxRecord = {
      id: '7d9f1c2e-3b4a-4c5d-8e6f-0a1b2c3d4e5f',
      attempts: 0,
      event: { operation: 'emitida.created', payload: {}, connectionId: 'c1' },
    } as OutboxRecord;
    const store = {
      getPending: jest.fn().mockResolvedValue([item]),
      markDrained: jest.fn().mockRejectedValueOnce(new Error('db down')).mockResolvedValue(undefined),
      recordAttempt: jest.fn().mockResolvedValue(undefined),
      markDeadLetter: jest.fn(),
    };
    // Fake BullMQ queue: a job whose id already exists is not added again.
    const jobs = new Map<string, unknown>();
    const queue = {
      add: jest.fn(async (_name: string, data: unknown, opts?: { jobId?: string }) => {
        const id = opts?.jobId ?? `auto-${jobs.size}`;
        if (!jobs.has(id)) jobs.set(id, data);
      }),
    };
    const cron = new OutboxDrainCron(store as any, queue as any);

    await cron.drain(); // published, but markDrained fails
    await cron.drain(); // next tick picks it up again

    expect(queue.add).toHaveBeenCalledTimes(2);
    expect(jobs.size).toBe(1);
    expect(store.markDrained).toHaveBeenCalledTimes(2);
  });
});
