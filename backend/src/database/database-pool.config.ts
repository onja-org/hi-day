import { ConfigService } from '@nestjs/config';

/**
 * The app pool's limits. Each is an env var with a default, so a deploy can
 * tune them without a release; migrations (data-source.ts) deliberately get
 * none of this, since a schema change may legitimately run for minutes.
 */
export const DATABASE_POOL_DEFAULTS = {
  /** Connections this process holds open at most — pg's own default. */
  DB_POOL_SIZE: 10,
  /**
   * How long a request waits for a free connection (or a new one to open)
   * before failing. pg's default is forever, which turns an exhausted pool
   * into requests that hang until the client gives up.
   */
  DB_CONNECTION_TIMEOUT_MS: 5_000,
  /** Postgres cancels any single statement that runs longer. */
  DB_STATEMENT_TIMEOUT_MS: 30_000,
  /**
   * Postgres ends a session that opened a transaction and then went quiet,
   * so a stuck request cannot hold its locks and its connection forever.
   */
  DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: 60_000,
} as const;

type PoolSetting = keyof typeof DATABASE_POOL_DEFAULTS;

function read(configService: ConfigService, key: PoolSetting): number {
  const raw = configService.get<string | number>(key);
  if (raw === undefined || raw === '') return DATABASE_POOL_DEFAULTS[key];
  const value = Number(raw);
  // A typo here must not quietly become "no limit" or a pool of zero.
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${key} must be a positive whole number, got "${raw}".`);
  }
  return value;
}

export function databasePoolOptions(configService: ConfigService) {
  return {
    poolSize: read(configService, 'DB_POOL_SIZE'),
    connectTimeoutMS: read(configService, 'DB_CONNECTION_TIMEOUT_MS'),
    extra: {
      statement_timeout: read(configService, 'DB_STATEMENT_TIMEOUT_MS'),
      idle_in_transaction_session_timeout: read(
        configService,
        'DB_IDLE_IN_TRANSACTION_TIMEOUT_MS',
      ),
    },
  };
}
