import { ServiceUnavailableException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { AppController } from './app.controller';
import { AppService, HEALTH_DATABASE_TIMEOUT_MS } from './app.service';

describe('AppController', () => {
  let appController: AppController;
  let query: jest.Mock;

  beforeEach(async () => {
    query = jest.fn().mockResolvedValue([{ '?column?': 1 }]);
    const app: TestingModule = await Test.createTestingModule({
      controllers: [AppController],
      providers: [AppService, { provide: DataSource, useValue: { query } }],
    }).compile();

    appController = app.get<AppController>(AppController);
  });

  afterEach(() => jest.useRealTimers());

  describe('root', () => {
    it('should return "Hello World!"', () => {
      expect(appController.getHello()).toBe('Hello World!');
    });
  });

  describe('health', () => {
    it('should return status ok once the database answers', async () => {
      await expect(appController.getHealth()).resolves.toEqual({
        status: 'ok',
        message: 'Backend is running',
      });
      expect(query).toHaveBeenCalledWith('SELECT 1');
    });

    it('is unavailable when the database is unreachable', async () => {
      query.mockRejectedValue(new Error('connect ECONNREFUSED'));

      await expect(appController.getHealth()).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
    });

    it('is unavailable when the database does not answer in time', async () => {
      jest.useFakeTimers();
      query.mockReturnValue(new Promise(() => {}));

      const health = appController.getHealth();
      const settled = expect(health).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      await jest.advanceTimersByTimeAsync(HEALTH_DATABASE_TIMEOUT_MS);
      await settled;
    });
  });
});
