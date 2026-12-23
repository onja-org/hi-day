import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuditLogModule } from '../../audit-log/modules/audit-log.module';
import { JwtAuthModule } from '../../auth/modules/jwt-auth.module';
import { RoleGuard } from '../../common/guards/role.guard';
import { Membership } from '../../database/entities/membership.entity';
import { Organisation } from '../../database/entities/organisation.entity';
import { SmartAlertCheck } from '../../database/entities/smart-alert-check.entity';
import { SmartAlertEmailFlag } from '../../database/entities/smart-alert-email-flag.entity';
import { SmartAlertEmail } from '../../database/entities/smart-alert-email.entity';
import { SmartAlertFlag } from '../../database/entities/smart-alert-flag.entity';
import { SmartAlertSettingsVersion } from '../../database/entities/smart-alert-settings.entity';
import { Team } from '../../database/entities/team.entity';
import { EmailModule } from '../../email/modules/email.module';
import { MembersModule } from '../../members/modules/members.module';
import { TimeEntriesModule } from '../../time-entries/modules/time-entries.module';
import { WorkClassificationModule } from '../../work-classification/modules/work-classification.module';
import { AlertEmailPreferencesController } from '../controllers/alert-email-preferences.controller';
import { AlertEmailUnsubscribeController } from '../controllers/alert-email-unsubscribe.controller';
import { SmartAlertsController } from '../controllers/smart-alerts.controller';
import { AlertEmailPreferencesService } from '../services/alert-email-preferences.service';
import { AlertEmailsService } from '../services/alert-emails.service';
import { HoursCheckService } from '../services/hours-check.service';
import { NonWorkCheckService } from '../services/non-work-check.service';
import { SmartAlertsService } from '../services/smart-alerts.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      SmartAlertSettingsVersion,
      SmartAlertFlag,
      SmartAlertCheck,
      SmartAlertEmail,
      SmartAlertEmailFlag,
      Organisation,
      Team,
      Membership,
    ]),
    AuditLogModule,
    EmailModule,
    JwtAuthModule,
    MembersModule,
    TimeEntriesModule,
    WorkClassificationModule,
  ],
  controllers: [
    SmartAlertsController,
    AlertEmailPreferencesController,
    AlertEmailUnsubscribeController,
  ],
  providers: [
    SmartAlertsService,
    HoursCheckService,
    NonWorkCheckService,
    AlertEmailsService,
    AlertEmailPreferencesService,
    RoleGuard,
  ],
  exports: [SmartAlertsService, HoursCheckService, NonWorkCheckService],
})
export class SmartAlertsModule {}
