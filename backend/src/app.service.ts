import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ScreenshotStorageService } from './screenshots/services/screenshot-storage.service';

/** A health check that hangs is as bad as one that fails. */
export const HEALTH_DATABASE_TIMEOUT_MS = 3_000;
export const HEALTH_STORAGE_TIMEOUT_MS = 5_000;

/**
 * How long one storage answer is reused. The route is public, so without
 * this anyone could make the API write to Wasabi as often as they liked;
 * with it, at most once a minute whoever asks.
 */
export const HEALTH_STORAGE_CACHE_MS = 60_000;

/**
 * A failure is kept for much less. The status page checks every minute
 * and needs two failures in a row before it reports an outage; a failure
 * kept for the full minute could answer both checks, so one storage blip
 * would count twice.
 */
export const HEALTH_STORAGE_FAILURE_CACHE_MS = 15_000;

export interface StorageHealth {
  /** `not_configured`: this install has no screenshot storage at all. */
  status: 'ok' | 'not_configured';
  message: string;
}

type StorageAnswer = { ok: true; health: StorageHealth } | { ok: false };

@Injectable()
export class AppService {
  private readonly logger = new Logger(AppService.name);
  private storageAnswer: {
    at: number;
    answer: Promise<StorageAnswer>;
    keepMs: number;
  } | null = null;

  constructor(
    private readonly dataSource: DataSource,
    private readonly storage: ScreenshotStorageService,
  ) {}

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

  /**
   * Whether screenshots can be stored: for the status page, which cannot
   * upload one itself (that takes a paired device). Writes a tiny object
   * with the same credentials uploads are signed with, so a revoked key,
   * a full or missing bucket, or Wasabi being down all read as down.
   * Not configured is an answer, not a failure: a self-hosted install
   * without storage is working as intended.
   */
  async getStorageHealth(): Promise<StorageHealth> {
    const answer = await this.cachedStorageAnswer();
    if (!answer.ok) {
      throw new ServiceUnavailableException({
        status: 'error',
        message: 'Screenshot storage unreachable',
      });
    }
    return answer.health;
  }

  private cachedStorageAnswer(): Promise<StorageAnswer> {
    const now = Date.now();
    if (
      this.storageAnswer &&
      now - this.storageAnswer.at < this.storageAnswer.keepMs
    ) {
      return this.storageAnswer.answer;
    }
    // Shared while in flight too, so a burst of requests makes one write.
    const answer = this.askStorage();
    const entry = { at: now, answer, keepMs: HEALTH_STORAGE_CACHE_MS };
    void answer.then((result) => {
      if (!result.ok) entry.keepMs = HEALTH_STORAGE_FAILURE_CACHE_MS;
    });
    this.storageAnswer = entry;
    return answer;
  }

  private async askStorage(): Promise<StorageAnswer> {
    if (!this.storage.isConfigured) {
      return {
        ok: true,
        health: {
          status: 'not_configured',
          message: 'Screenshot storage is not configured',
        },
      };
    }
    try {
      await this.storage.probeWrite(HEALTH_STORAGE_TIMEOUT_MS);
      return {
        ok: true,
        health: {
          status: 'ok',
          message: 'Screenshot storage is accepting uploads',
        },
      };
    } catch (error) {
      // The reason stays in the log: the response is public.
      this.logger.warn(
        `Screenshot storage health check failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { ok: false };
    }
  }
}
