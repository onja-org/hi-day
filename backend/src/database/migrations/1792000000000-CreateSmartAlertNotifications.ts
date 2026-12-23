import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The notification bell: one smart alerts notification per admin or
 * manager per morning, and the flags each carries. Hand-written, same
 * reasoning as `1790860000000-CreateSavedReports`.
 */
export class CreateSmartAlertNotifications1792000000000 implements MigrationInterface {
  name = 'CreateSmartAlertNotifications1792000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "smart_alert_notifications" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "organisationId" uuid NOT NULL,
        "membershipId" uuid NOT NULL,
        "dayKey" character varying(10) NOT NULL,
        "readAt" TIMESTAMP WITH TIME ZONE,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_smart_alert_notifications_id" PRIMARY KEY ("id")
      )
    `);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_smart_alert_notifications_membership_day" ON "smart_alert_notifications" ("membershipId", "dayKey")`,
    );
    await queryRunner.query(
      `ALTER TABLE "smart_alert_notifications" ADD CONSTRAINT "FK_smart_alert_notifications_organisationId" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE CASCADE ON UPDATE CASCADE`,
    );
    await queryRunner.query(
      `ALTER TABLE "smart_alert_notifications" ADD CONSTRAINT "FK_smart_alert_notifications_membershipId" FOREIGN KEY ("membershipId") REFERENCES "memberships"("id") ON DELETE CASCADE ON UPDATE CASCADE`,
    );

    await queryRunner.query(`
      CREATE TABLE "smart_alert_notification_flags" (
        "notificationId" uuid NOT NULL,
        "flagId" uuid NOT NULL,
        CONSTRAINT "PK_smart_alert_notification_flags" PRIMARY KEY ("notificationId", "flagId")
      )
    `);
    await queryRunner.query(
      `ALTER TABLE "smart_alert_notification_flags" ADD CONSTRAINT "FK_smart_alert_notification_flags_notificationId" FOREIGN KEY ("notificationId") REFERENCES "smart_alert_notifications"("id") ON DELETE CASCADE ON UPDATE CASCADE`,
    );
    await queryRunner.query(
      `ALTER TABLE "smart_alert_notification_flags" ADD CONSTRAINT "FK_smart_alert_notification_flags_flagId" FOREIGN KEY ("flagId") REFERENCES "smart_alert_flags"("id") ON DELETE CASCADE ON UPDATE CASCADE`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "smart_alert_notification_flags"`);
    await queryRunner.query(`DROP TABLE "smart_alert_notifications"`);
  }
}
