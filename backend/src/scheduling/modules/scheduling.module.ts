import { Module } from '@nestjs/common';
import { CronShutdownService } from '../services/cron-shutdown.service';

/** SchedulerRegistry comes from the global ScheduleModule.forRoot(). */
@Module({ providers: [CronShutdownService] })
export class SchedulingModule {}
