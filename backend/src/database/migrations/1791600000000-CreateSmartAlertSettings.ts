import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Dated copies of each Organisation's smart alert settings. Nothing is
 * seeded: with no row, every alert is off.
 *
 * Hand-written, same reasoning as `1790860000000-CreateSavedReports`.
 */
export class CreateSmartAlertSettings1791600000000 implements MigrationInterface {
  name = 'CreateSmartAlertSettings1791600000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "smart_alert_settings" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "organisationId" uuid NOT NULL,
        "settings" jsonb NOT NULL,
        "createdByUserId" uuid,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_smart_alert_settings_id" PRIMARY KEY ("id")
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "IDX_smart_alert_settings_organisationId_createdAt" ON "smart_alert_settings" ("organisationId", "createdAt")`,
    );
    await queryRunner.query(`
      ALTER TABLE "smart_alert_settings"
      ADD CONSTRAINT "FK_smart_alert_settings_organisationId"
      FOREIGN KEY ("organisationId") REFERENCES "organisations"("id")
      ON DELETE CASCADE ON UPDATE CASCADE
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "smart_alert_settings"`);
  }
}
