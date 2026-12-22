import { BeforeApplicationShutdown, Injectable, Logger } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';

/**
 * Longest a shutdown waits for running jobs. Below docker-compose's
 * `stop_grace_period` for the backend, so the process exits on its own
 * rather than being killed mid-transaction.
 */
export const CRON_SHUTDOWN_TIMEOUT_MS = 25_000;
const POLL_MS = 100;

/**
 * Lets a scheduled job finish before the database goes away. Nest destroys
 * the TypeORM DataSource in `onApplicationShutdown`, and the scheduler only
 * stops its jobs in that same phase without waiting for a running one — so
 * a SIGTERM during the hourly purge or day split cut it off mid-write.
 * This runs a phase earlier: it stops every job, so none starts, then waits
 * for the ones already running.
 *
 * Relies on every @Cron setting `waitForCompletion: true`. Without it the
 * cron library marks a job finished as soon as its async handler returns a
 * promise, and there is nothing to wait for.
 */
@Injectable()
export class CronShutdownService implements BeforeApplicationShutdown {
  private readonly logger = new Logger(CronShutdownService.name);

  constructor(private readonly schedulerRegistry: SchedulerRegistry) {}

  async beforeApplicationShutdown(): Promise<void> {
    const jobs = [...this.schedulerRegistry.getCronJobs()];
    for (const [, job] of jobs) void job.stop();

    const running = () =>
      jobs.filter(([, job]) => job.isCallbackRunning).map(([name]) => name);
    if (running().length === 0) return;

    this.logger.log(`Waiting for ${running().join(', ')} to finish.`);
    const deadline = Date.now() + CRON_SHUTDOWN_TIMEOUT_MS;
    while (running().length > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    const unfinished = running();
    if (unfinished.length > 0) {
      this.logger.warn(
        `Shutting down with ${unfinished.join(', ')} still running.`,
      );
    }
  }
}
