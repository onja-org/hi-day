import { Controller, Get } from '@nestjs/common';
import { AppService, type StorageHealth } from './app.service';

@Controller()
export class AppController {
  constructor(private readonly appService: AppService) {}

  @Get()
  getHello(): string {
    return this.appService.getHello();
  }

  @Get('health')
  getHealth(): Promise<{ status: string; message: string }> {
    return this.appService.getHealth();
  }

  /** For the hiday Cloud status page — see `AppService.getStorageHealth`. */
  @Get('health/storage')
  getStorageHealth(): Promise<StorageHealth> {
    return this.appService.getStorageHealth();
  }
}
