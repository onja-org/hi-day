import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { AuditLogService } from '../../audit-log/services/audit-log.service';
import { JobSite } from '../../database/entities/job-site.entity';
import { Organisation } from '../../database/entities/organisation.entity';
import { UpsertJobSiteDto } from '../dto/upsert-job-site.dto';
import {
  cleanLocation,
  DEFAULT_LOCATION_TRACKING,
  jobSiteAt,
  type LocationStamp,
  MAX_JOB_SITES,
} from '../location-tracking';

export interface JobSiteSummary {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  radiusMeters: number;
}

/**
 * The Organisation's Job sites (ADR-0042), and turning what a phone reports
 * into the location stamp kept on a Time entry.
 *
 * Reading the list is open to every active Membership — it is where the
 * company works, not anything about a person — while changing it is
 * admin-only, enforced on the routes.
 */
@Injectable()
export class JobSitesService {
  constructor(
    @InjectRepository(JobSite)
    private readonly sites: Repository<JobSite>,
    @InjectRepository(Organisation)
    private readonly organisations: Repository<Organisation>,
    private readonly dataSource: DataSource,
    private readonly auditLogService: AuditLogService,
  ) {}

  async list(organisationId: string): Promise<JobSiteSummary[]> {
    const rows = await this.sites.find({
      where: { organisationId },
      order: { name: 'ASC' },
    });
    return rows.map(toSummary);
  }

  /**
   * What a phone's start or stop leaves on the entry: null unless the
   * Organisation has location tracking on and the reported fix is usable.
   * Never throws on a bad fix — see `cleanLocation`.
   */
  async stampFor(
    organisationId: string,
    raw: unknown,
  ): Promise<LocationStamp | null> {
    if (raw === undefined || raw === null) return null;
    if (!(await this.isTrackingLocation(organisationId))) return null;
    const fix = cleanLocation(raw);
    if (!fix) return null;
    const site = jobSiteAt(fix, await this.list(organisationId));
    return { ...fix, jobSiteName: site?.name ?? null };
  }

  async isTrackingLocation(organisationId: string): Promise<boolean> {
    const organisation = await this.organisations.findOneBy({
      id: organisationId,
    });
    const settings = (organisation?.settings ?? {}) as {
      locationTracking?: boolean;
    };
    return settings.locationTracking ?? DEFAULT_LOCATION_TRACKING;
  }

  async create(
    organisationId: string,
    actorUserId: string,
    dto: UpsertJobSiteDto,
  ): Promise<JobSiteSummary> {
    const count = await this.sites.countBy({ organisationId });
    if (count >= MAX_JOB_SITES) {
      throw new BadRequestException(
        `An organisation can have at most ${MAX_JOB_SITES} job sites`,
      );
    }
    await this.assertNameIsFree(organisationId, dto.name);

    const saved = await this.sites.save(
      this.sites.create({ organisationId, ...fields(dto) }),
    );

    await this.dataSource.transaction((manager) =>
      this.auditLogService.record(manager, {
        action: 'job_site.created',
        organisationId,
        actorUserId,
        metadata: { jobSiteId: saved.id, ...fields(saved) },
      }),
    );

    return toSummary(saved);
  }

  async update(
    organisationId: string,
    actorUserId: string,
    siteId: string,
    dto: UpsertJobSiteDto,
  ): Promise<JobSiteSummary> {
    const site = await this.findOwned(organisationId, siteId);
    if (site.name.toLowerCase() !== dto.name.toLowerCase()) {
      await this.assertNameIsFree(organisationId, dto.name, siteId);
    }

    const before = fields(site);
    Object.assign(site, fields(dto));
    const saved = await this.sites.save(site);

    await this.dataSource.transaction((manager) =>
      this.auditLogService.record(manager, {
        action: 'job_site.updated',
        organisationId,
        actorUserId,
        metadata: { jobSiteId: saved.id, from: before, to: fields(saved) },
      }),
    );

    return toSummary(saved);
  }

  async remove(
    organisationId: string,
    actorUserId: string,
    siteId: string,
  ): Promise<void> {
    const site = await this.findOwned(organisationId, siteId);
    await this.sites.remove(site);

    await this.dataSource.transaction((manager) =>
      this.auditLogService.record(manager, {
        action: 'job_site.deleted',
        organisationId,
        actorUserId,
        metadata: { jobSiteId: siteId, name: site.name },
      }),
    );
  }

  private async findOwned(
    organisationId: string,
    siteId: string,
  ): Promise<JobSite> {
    const site = await this.sites.findOneBy({ id: siteId, organisationId });
    if (!site) {
      throw new NotFoundException('Job site not found');
    }
    return site;
  }

  /**
   * The unique index is on `LOWER("name")`, so the check is too — otherwise
   * a duplicate reaches the insert and surfaces as a 500.
   */
  private async assertNameIsFree(
    organisationId: string,
    name: string,
    exceptId?: string,
  ): Promise<void> {
    const query = this.sites
      .createQueryBuilder('site')
      .where('site.organisationId = :organisationId', { organisationId })
      .andWhere('LOWER(site.name) = LOWER(:name)', { name });
    if (exceptId) {
      query.andWhere('site.id != :exceptId', { exceptId });
    }
    if ((await query.getCount()) > 0) {
      throw new BadRequestException('A job site with that name already exists');
    }
  }
}

function fields(
  site: Pick<JobSite, 'name' | 'latitude' | 'longitude' | 'radiusMeters'>,
) {
  return {
    name: site.name,
    latitude: site.latitude,
    longitude: site.longitude,
    radiusMeters: site.radiusMeters,
  };
}

function toSummary(site: JobSite): JobSiteSummary {
  return { id: site.id, ...fields(site) };
}
