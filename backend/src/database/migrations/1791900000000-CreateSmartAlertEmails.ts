import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The morning alert email: who it went to and when, which flags each one
 * carried, and each person's own off switch — separate from their summary
 * email choices. Hand-written, same reasoning as
 * `1790860000000-CreateSavedReports`.
 */
export class CreateSmartAlertEmails1791900000000 implements MigrationInterface {
  name = 'CreateSmartAlertEmails1791900000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "smart_alert_emails" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "organisationId" uuid NOT NULL,
        "membershipId" uuid NOT NULL,
        "dayKey" character varying(10) NOT NULL,
        "sentAt" TIMESTAMP WITH TIME ZONE,
        "error" text,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_smart_alert_emails_id" PRIMARY KEY ("id")
      )
    `);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_smart_alert_emails_membership_day" ON "smart_alert_emails" ("membershipId", "dayKey")`,
    );
    await queryRunner.query(
      `ALTER TABLE "smart_alert_emails" ADD CONSTRAINT "FK_smart_alert_emails_organisationId" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE CASCADE ON UPDATE CASCADE`,
    );
    await queryRunner.query(
      `ALTER TABLE "smart_alert_emails" ADD CONSTRAINT "FK_smart_alert_emails_membershipId" FOREIGN KEY ("membershipId") REFERENCES "memberships"("id") ON DELETE CASCADE ON UPDATE CASCADE`,
    );

    await queryRunner.query(`
      CREATE TABLE "smart_alert_email_flags" (
        "emailId" uuid NOT NULL,
        "flagId" uuid NOT NULL,
        CONSTRAINT "PK_smart_alert_email_flags" PRIMARY KEY ("emailId", "flagId")
      )
    `);
    await queryRunner.query(
      `ALTER TABLE "smart_alert_email_flags" ADD CONSTRAINT "FK_smart_alert_email_flags_emailId" FOREIGN KEY ("emailId") REFERENCES "smart_alert_emails"("id") ON DELETE CASCADE ON UPDATE CASCADE`,
    );
    await queryRunner.query(
      `ALTER TABLE "smart_alert_email_flags" ADD CONSTRAINT "FK_smart_alert_email_flags_flagId" FOREIGN KEY ("flagId") REFERENCES "smart_alert_flags"("id") ON DELETE CASCADE ON UPDATE CASCADE`,
    );

    await queryRunner.query(
      `ALTER TABLE "memberships" ADD "smartAlertEmailsOff" boolean NOT NULL DEFAULT false`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "memberships" DROP COLUMN "smartAlertEmailsOff"`,
    );
    await queryRunner.query(`DROP TABLE "smart_alert_email_flags"`);
    await queryRunner.query(`DROP TABLE "smart_alert_emails"`);
  }
}
