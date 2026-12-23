import { MigrationInterface, QueryRunner } from 'typeorm';

/** Lets a reader delete people from their own notification. */
export class AddSmartAlertNotificationFlagRemovedAt1792300000000 implements MigrationInterface {
  name = 'AddSmartAlertNotificationFlagRemovedAt1792300000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "smart_alert_notification_flags" ADD "removedAt" TIMESTAMP WITH TIME ZONE`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "smart_alert_notification_flags" DROP COLUMN "removedAt"`,
    );
  }
}
