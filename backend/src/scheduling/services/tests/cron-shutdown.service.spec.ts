import { SchedulerRegistry } from '@nestjs/schedule';
import {
  CRON_SHUTDOWN_TIMEOUT_MS,
  CronShutdownService,
} from '../cron-shutdown.service';

type FakeJob = { stop: jest.Mock; isCallbackRunning: boolean };

function job(isCallbackRunning = false): FakeJob {
  return { stop: jest.fn(), isCallbackRunning };
}

function serviceWith(jobs: Record<string, FakeJob>) {
  const registry = {
    getCronJobs: () => new Map(Object.entries(jobs)),
  } as unknown as SchedulerRegistry;
  return new CronShutdownService(registry);
}

describe('CronShutdownService', () => {
  afterEach(() => jest.useRealTimers());

  it('stops every job so none starts during shutdown', async () => {
    const jobs = { purge: job(), split: job() };

    await serviceWith(jobs).beforeApplicationShutdown();

    expect(jobs.purge.stop).toHaveBeenCalled();
    expect(jobs.split.stop).toHaveBeenCalled();
  });

  it('waits for a running job to finish', async () => {
    jest.useFakeTimers();
    const purge = job(true);
    let finished = false;

    const shutdown = serviceWith({ purge })
      .beforeApplicationShutdown()
      .then(() => (finished = true));

    await jest.advanceTimersByTimeAsync(1_000);
    expect(finished).toBe(false);

    purge.isCallbackRunning = false;
    await jest.advanceTimersByTimeAsync(200);
    await shutdown;
    expect(finished).toBe(true);
  });

  it('gives up on a job that outlasts the timeout', async () => {
    jest.useFakeTimers();
    let finished = false;

    const shutdown = serviceWith({ stuck: job(true) })
      .beforeApplicationShutdown()
      .then(() => (finished = true));

    await jest.advanceTimersByTimeAsync(CRON_SHUTDOWN_TIMEOUT_MS + 200);
    await shutdown;
    expect(finished).toBe(true);
  });
});
