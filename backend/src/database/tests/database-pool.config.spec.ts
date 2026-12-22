import { ConfigService } from '@nestjs/config';
import { databasePoolOptions } from '../database-pool.config';

function config(values: Record<string, string>): ConfigService {
  return new ConfigService(values);
}

describe('databasePoolOptions', () => {
  it('limits the pool by default', () => {
    expect(databasePoolOptions(config({}))).toEqual({
      poolSize: 10,
      connectTimeoutMS: 5000,
      extra: {
        statement_timeout: 30000,
        idle_in_transaction_session_timeout: 60000,
      },
    });
  });

  it('takes each limit from the environment', () => {
    expect(
      databasePoolOptions(
        config({
          DB_POOL_SIZE: '25',
          DB_CONNECTION_TIMEOUT_MS: '2000',
          DB_STATEMENT_TIMEOUT_MS: '15000',
          DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: '45000',
        }),
      ),
    ).toEqual({
      poolSize: 25,
      connectTimeoutMS: 2000,
      extra: {
        statement_timeout: 15000,
        idle_in_transaction_session_timeout: 45000,
      },
    });
  });

  it('treats a blank value as unset', () => {
    expect(databasePoolOptions(config({ DB_POOL_SIZE: '' })).poolSize).toBe(10);
  });

  it.each(['0', '-5', 'ten', '2.5'])(
    'refuses %s rather than silently removing a limit',
    (value) => {
      expect(() =>
        databasePoolOptions(config({ DB_STATEMENT_TIMEOUT_MS: value })),
      ).toThrow('DB_STATEMENT_TIMEOUT_MS must be a positive whole number');
    },
  );
});
