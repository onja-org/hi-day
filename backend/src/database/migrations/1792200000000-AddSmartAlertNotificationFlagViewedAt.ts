import { MigrationInterface, QueryRunner } from 'typeorm';

/** Which people in a notification its reader has already looked at. */
export class AddSmartAlertNotificationFlagViewedAt1792200000000 implements MigrationInterface {
  name = 'AddSmartAlertNotificationFlagViewedAt1792200000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "smart_alert_notification_flags" ADD "viewedAt" TIMESTAMP WITH TIME ZONE`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "smart_alert_notification_flags" DROP COLUMN "viewedAt"`,
    );
  }
}
