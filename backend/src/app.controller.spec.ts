import { ServiceUnavailableException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { AppController } from './app.controller';
import {
  AppService,
  HEALTH_DATABASE_TIMEOUT_MS,
  HEALTH_STORAGE_CACHE_MS,
  HEALTH_STORAGE_FAILURE_CACHE_MS,
} from './app.service';
import { ScreenshotStorageService } from './screenshots/services/screenshot-storage.service';

describe('AppController', () => {
  let appController: AppController;
  let query: jest.Mock;
  let storage: { isConfigured: boolean; probeWrite: jest.Mock };

  beforeEach(async () => {
    query = jest.fn().mockResolvedValue([{ '?column?': 1 }]);
    storage = {
      isConfigured: true,
      probeWrite: jest.fn().mockResolvedValue(undefined),
    };
    const app: TestingModule = await Test.createTestingModule({
      controllers: [AppController],
      providers: [
        AppService,
        { provide: DataSource, useValue: { query } },
        { provide: ScreenshotStorageService, useValue: storage },
      ],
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

  describe('storage health', () => {
    it('is ok once a write to storage succeeds', async () => {
      await expect(appController.getStorageHealth()).resolves.toMatchObject({
        status: 'ok',
      });
      expect(storage.probeWrite).toHaveBeenCalledTimes(1);
    });

    it('is unavailable when storage refuses the write, without saying why', async () => {
      storage.probeWrite.mockRejectedValue(
        new Error('InvalidAccessKeyId: secret detail'),
      );

      const failure = await appController
        .getStorageHealth()
        .catch((e: unknown) => e);

      expect(failure).toBeInstanceOf(ServiceUnavailableException);
      expect(
        JSON.stringify((failure as ServiceUnavailableException).getResponse()),
      ).not.toContain('secret detail');
    });

    it('reports an install without storage as not configured, not down', async () => {
      storage.isConfigured = false;

      await expect(appController.getStorageHealth()).resolves.toMatchObject({
        status: 'not_configured',
      });
      expect(storage.probeWrite).not.toHaveBeenCalled();
    });

    it('writes at most once a minute however often it is asked', async () => {
      jest.useFakeTimers();
      await Promise.all([
        appController.getStorageHealth(),
        appController.getStorageHealth(),
        appController.getStorageHealth(),
      ]);
      await appController.getStorageHealth();
      expect(storage.probeWrite).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(HEALTH_STORAGE_CACHE_MS);
      await appController.getStorageHealth();
      expect(storage.probeWrite).toHaveBeenCalledTimes(2);
    });

    it('keeps a failure only briefly, so one blip cannot answer two status checks', async () => {
      jest.useFakeTimers();
      storage.probeWrite.mockRejectedValueOnce(new Error('down'));

      await expect(appController.getStorageHealth()).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      await expect(appController.getStorageHealth()).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(storage.probeWrite).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(HEALTH_STORAGE_FAILURE_CACHE_MS);
      await expect(appController.getStorageHealth()).resolves.toMatchObject({
        status: 'ok',
      });
      expect(HEALTH_STORAGE_FAILURE_CACHE_MS).toBeLessThan(
        HEALTH_STORAGE_CACHE_MS / 2,
      );
    });
  });
});
