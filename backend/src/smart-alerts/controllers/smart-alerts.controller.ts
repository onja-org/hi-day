import { Body, Controller, Get, Put, Req, UseGuards } from '@nestjs/common';
import type { AuthenticatedRequest } from '../../auth/jwt-auth.guard';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard';
import { RequireRole } from '../../common/decorators/require-role.decorator';
import { RoleGuard } from '../../common/guards/role.guard';
import { MembershipRole } from '../../database/entities/membership-role.enum';
import { UpdateSmartAlertsDto } from '../dto/update-smart-alerts.dto';
import type { SmartAlertsView } from '../services/smart-alerts.service';
import { SmartAlertsService } from '../services/smart-alerts.service';

/** Which smart alerts are on and their limits — admin-only. */
@Controller('organisations/:id/smart-alerts')
@UseGuards(JwtAuthGuard, RoleGuard)
export class SmartAlertsController {
  constructor(private readonly smartAlertsService: SmartAlertsService) {}

  @Get()
  @RequireRole(MembershipRole.ADMIN)
  get(@Req() request: AuthenticatedRequest): Promise<SmartAlertsView> {
    return this.smartAlertsService.getView(request.organisationId!);
  }

  @Put()
  @RequireRole(MembershipRole.ADMIN)
  save(
    @Body() dto: UpdateSmartAlertsDto,
    @Req() request: AuthenticatedRequest,
  ): Promise<SmartAlertsView> {
    return this.smartAlertsService.save(
      request.organisationId!,
      request.userId,
      dto,
    );
  }
}
