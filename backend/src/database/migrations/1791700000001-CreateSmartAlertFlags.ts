import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * People flagged by smart alerts, and which days and weeks have been
 * checked. Hand-written, same reasoning as
 * `1790860000000-CreateSavedReports`.
 */
export class CreateSmartAlertFlags1791700000001 implements MigrationInterface {
  name = 'CreateSmartAlertFlags1791700000001';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "smart_alert_flags" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "organisationId" uuid NOT NULL,
        "membershipId" uuid NOT NULL,
        "alert" character varying(20) NOT NULL,
        "period" character varying(10) NOT NULL,
        "periodStart" character varying(10) NOT NULL,
        "expectedSeconds" integer NOT NULL,
        "workedSeconds" integer NOT NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_smart_alert_flags_id" PRIMARY KEY ("id")
      )
    `);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_smart_alert_flags_membership_alert_period" ON "smart_alert_flags" ("membershipId", "alert", "period", "periodStart")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_smart_alert_flags_organisationId_periodStart" ON "smart_alert_flags" ("organisationId", "periodStart")`,
    );
    await queryRunner.query(
      `ALTER TABLE "smart_alert_flags" ADD CONSTRAINT "FK_smart_alert_flags_organisationId" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE CASCADE ON UPDATE CASCADE`,
    );
    await queryRunner.query(
      `ALTER TABLE "smart_alert_flags" ADD CONSTRAINT "FK_smart_alert_flags_membershipId" FOREIGN KEY ("membershipId") REFERENCES "memberships"("id") ON DELETE CASCADE ON UPDATE CASCADE`,
    );

    await queryRunner.query(`
      CREATE TABLE "smart_alert_checks" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "organisationId" uuid NOT NULL,
        "kind" character varying(20) NOT NULL,
        "period" character varying(10) NOT NULL,
        "periodStart" character varying(10) NOT NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_smart_alert_checks_id" PRIMARY KEY ("id")
      )
    `);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_smart_alert_checks_organisation_kind_period" ON "smart_alert_checks" ("organisationId", "kind", "period", "periodStart")`,
    );
    await queryRunner.query(
      `ALTER TABLE "smart_alert_checks" ADD CONSTRAINT "FK_smart_alert_checks_organisationId" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE CASCADE ON UPDATE CASCADE`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "smart_alert_checks"`);
    await queryRunner.query(`DROP TABLE "smart_alert_flags"`);
  }
}
