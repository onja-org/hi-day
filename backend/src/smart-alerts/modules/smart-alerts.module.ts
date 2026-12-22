import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { JwtAuthModule } from '../../auth/modules/jwt-auth.module';
import { RoleGuard } from '../../common/guards/role.guard';
import { Membership } from '../../database/entities/membership.entity';
import { Organisation } from '../../database/entities/organisation.entity';
import { SmartAlertSettingsVersion } from '../../database/entities/smart-alert-settings.entity';
import { Team } from '../../database/entities/team.entity';
import { SmartAlertsController } from '../controllers/smart-alerts.controller';
import { SmartAlertsService } from '../services/smart-alerts.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      SmartAlertSettingsVersion,
      Organisation,
      Team,
      Membership,
    ]),
    JwtAuthModule,
  ],
  controllers: [SmartAlertsController],
  providers: [SmartAlertsService, RoleGuard],
  exports: [SmartAlertsService],
})
export class SmartAlertsModule {}
