import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { DataSource } from 'typeorm';

/** A health check that hangs is as bad as one that fails. */
export const HEALTH_DATABASE_TIMEOUT_MS = 3_000;

@Injectable()
export class AppService {
  constructor(private readonly dataSource: DataSource) {}

  getHello(): string {
    return 'Hello World!';
  }

  /**
   * Answers ok only once the database does too: an API that is up but
   * cannot reach Postgres fails every real request, so a monitor watching
   * this must see it as down. 503 rather than 500, the status load
   * balancers and uptime checks read as "take out of rotation".
   */
  async getHealth(): Promise<{ status: string; message: string }> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.dataSource.query('SELECT 1'),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('timed out')),
            HEALTH_DATABASE_TIMEOUT_MS,
          );
        }),
      ]);
    } catch {
      throw new ServiceUnavailableException({
        status: 'error',
        message: 'Database unreachable',
      });
    } finally {
      clearTimeout(timer);
    }
    return { status: 'ok', message: 'Backend is running' };
  }
}
