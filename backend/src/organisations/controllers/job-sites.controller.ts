import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { AuthenticatedRequest } from '../../auth/jwt-auth.guard';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard';
import { RequireRole } from '../../common/decorators/require-role.decorator';
import { RoleGuard } from '../../common/guards/role.guard';
import { MembershipRole } from '../../database/entities/membership-role.enum';
import { UpsertJobSiteDto } from '../dto/upsert-job-site.dto';
import type { JobSiteSummary } from '../services/job-sites.service';
import { JobSitesService } from '../services/job-sites.service';

/**
 * The Organisation's Job sites (ADR-0042). Reading is open to every role;
 * changing the list is admin-only, like the rest of Settings.
 */
@Controller('organisations/:id/job-sites')
@UseGuards(JwtAuthGuard, RoleGuard)
export class JobSitesController {
  constructor(private readonly jobSitesService: JobSitesService) {}

  @Get()
  @RequireRole(
    MembershipRole.ADMIN,
    MembershipRole.MANAGER,
    MembershipRole.MEMBER,
    MembershipRole.FINANCE,
  )
  list(@Req() request: AuthenticatedRequest): Promise<JobSiteSummary[]> {
    return this.jobSitesService.list(request.organisationId!);
  }

  @Post()
  @RequireRole(MembershipRole.ADMIN)
  async create(
    @Body() dto: UpsertJobSiteDto,
    @Req() request: AuthenticatedRequest,
  ): Promise<{ jobSite: JobSiteSummary; message: string }> {
    const jobSite = await this.jobSitesService.create(
      request.organisationId!,
      request.userId,
      dto,
    );
    return { jobSite, message: 'Job site added' };
  }

  @Put(':siteId')
  @RequireRole(MembershipRole.ADMIN)
  async update(
    @Param('siteId', ParseUUIDPipe) siteId: string,
    @Body() dto: UpsertJobSiteDto,
    @Req() request: AuthenticatedRequest,
  ): Promise<{ jobSite: JobSiteSummary; message: string }> {
    const jobSite = await this.jobSitesService.update(
      request.organisationId!,
      request.userId,
      siteId,
      dto,
    );
    return { jobSite, message: 'Job site updated' };
  }

  @Delete(':siteId')
  @RequireRole(MembershipRole.ADMIN)
  async remove(
    @Param('siteId', ParseUUIDPipe) siteId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<{ message: string }> {
    await this.jobSitesService.remove(
      request.organisationId!,
      request.userId,
      siteId,
    );
    return { message: 'Job site deleted' };
  }
}
