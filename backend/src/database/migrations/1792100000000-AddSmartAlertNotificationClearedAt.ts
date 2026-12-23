import { MigrationInterface, QueryRunner } from 'typeorm';

/** Lets a reader clear their notification bell without the morning job
 * adding the cleared notifications back. */
export class AddSmartAlertNotificationClearedAt1792100000000 implements MigrationInterface {
  name = 'AddSmartAlertNotificationClearedAt1792100000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "smart_alert_notifications" ADD "clearedAt" TIMESTAMP WITH TIME ZONE`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "smart_alert_notifications" DROP COLUMN "clearedAt"`,
    );
  }
}
