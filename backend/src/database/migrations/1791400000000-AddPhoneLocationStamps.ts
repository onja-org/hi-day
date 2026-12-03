import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Phone location stamps on Time entries, and the Organisation's Job sites
 * (ADR-0042). Every new column is nullable and nothing is backfilled: no
 * location was ever recorded before this, and the setting that turns it on
 * defaults to off.
 *
 * Hand-written: `migration:generate` rewrites unrelated foreign keys across
 * the schema.
 */
export class AddPhoneLocationStamps1791400000000 implements MigrationInterface {
  name = 'AddPhoneLocationStamps1791400000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "time_entries"
        ADD COLUMN "startLatitude" double precision,
        ADD COLUMN "startLongitude" double precision,
        ADD COLUMN "startAccuracyMeters" integer,
        ADD COLUMN "startJobSiteName" character varying(100),
        ADD COLUMN "stopLatitude" double precision,
        ADD COLUMN "stopLongitude" double precision,
        ADD COLUMN "stopAccuracyMeters" integer,
        ADD COLUMN "stopJobSiteName" character varying(100)
    `);

    await queryRunner.query(`
      CREATE TABLE "job_sites" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "organisationId" uuid NOT NULL,
        "name" character varying(100) NOT NULL,
        "latitude" double precision NOT NULL,
        "longitude" double precision NOT NULL,
        "radiusMeters" integer NOT NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_job_sites_id" PRIMARY KEY ("id")
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "IDX_job_sites_organisationId" ON "job_sites" ("organisationId")`,
    );
    // Case-insensitive, like Reasons: two sites called "Office" and
    // "office" would be indistinguishable on a timesheet.
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_job_sites_organisationId_name" ON "job_sites" ("organisationId", LOWER("name"))`,
    );
    await queryRunner.query(`
      ALTER TABLE "job_sites"
      ADD CONSTRAINT "FK_job_sites_organisationId"
      FOREIGN KEY ("organisationId") REFERENCES "organisations"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "job_sites"`);
    await queryRunner.query(`
      ALTER TABLE "time_entries"
        DROP COLUMN "startLatitude",
        DROP COLUMN "startLongitude",
        DROP COLUMN "startAccuracyMeters",
        DROP COLUMN "startJobSiteName",
        DROP COLUMN "stopLatitude",
        DROP COLUMN "stopLongitude",
        DROP COLUMN "stopAccuracyMeters",
        DROP COLUMN "stopJobSiteName"
    `);
  }
}
