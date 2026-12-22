import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { JwtAuthModule } from '../../auth/modules/jwt-auth.module';
import { RoleGuard } from '../../common/guards/role.guard';
import { Membership } from '../../database/entities/membership.entity';
import { Organisation } from '../../database/entities/organisation.entity';
import { SmartAlertCheck } from '../../database/entities/smart-alert-check.entity';
import { SmartAlertFlag } from '../../database/entities/smart-alert-flag.entity';
import { SmartAlertSettingsVersion } from '../../database/entities/smart-alert-settings.entity';
import { Team } from '../../database/entities/team.entity';
import { TimeEntriesModule } from '../../time-entries/modules/time-entries.module';
import { WorkClassificationModule } from '../../work-classification/modules/work-classification.module';
import { SmartAlertsController } from '../controllers/smart-alerts.controller';
import { HoursCheckService } from '../services/hours-check.service';
import { NonWorkCheckService } from '../services/non-work-check.service';
import { SmartAlertsService } from '../services/smart-alerts.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      SmartAlertSettingsVersion,
      SmartAlertFlag,
      SmartAlertCheck,
      Organisation,
      Team,
      Membership,
    ]),
    JwtAuthModule,
    TimeEntriesModule,
    WorkClassificationModule,
  ],
  controllers: [SmartAlertsController],
  providers: [
    SmartAlertsService,
    HoursCheckService,
    NonWorkCheckService,
    RoleGuard,
  ],
  exports: [SmartAlertsService, HoursCheckService, NonWorkCheckService],
})
export class SmartAlertsModule {}
