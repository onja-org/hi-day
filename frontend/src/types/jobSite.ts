import type { ApiResult } from "./api";

/** A place the organisation works at, as a circle on the map. Phones remind
 * people to start or stop their timer when they arrive or leave, and a
 * start or stop inside one is labelled with its name. */
export type JobSite = {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  radiusMeters: number;
};

export type JobSiteInput = Omit<JobSite, "id">;

export type GetJobSitesResult =
  | { ok: true; jobSites: JobSite[] }
  | { ok: false; message: string };

export type SaveJobSiteResult = ApiResult<{ jobSite: JobSite }>;

export type DeleteJobSiteResult = ApiResult;
