import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Non-work flags carry their figures in `details` rather than expected and
 * worked hours, so those two become optional.
 */
export class AddSmartAlertFlagDetails1791800000000 implements MigrationInterface {
  name = 'AddSmartAlertFlagDetails1791800000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "smart_alert_flags" ALTER COLUMN "expectedSeconds" DROP NOT NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE "smart_alert_flags" ALTER COLUMN "workedSeconds" DROP NOT NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE "smart_alert_flags" ADD "details" jsonb`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DELETE FROM "smart_alert_flags" WHERE "details" IS NOT NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE "smart_alert_flags" DROP COLUMN "details"`,
    );
    await queryRunner.query(
      `ALTER TABLE "smart_alert_flags" ALTER COLUMN "workedSeconds" SET NOT NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE "smart_alert_flags" ALTER COLUMN "expectedSeconds" SET NOT NULL`,
    );
  }
}
