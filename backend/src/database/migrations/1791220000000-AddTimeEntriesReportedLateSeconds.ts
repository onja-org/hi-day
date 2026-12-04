import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddTimeEntriesReportedLateSeconds1791220000000 implements MigrationInterface {
  name = 'AddTimeEntriesReportedLateSeconds1791220000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Nullable with no default: existing rows read as "heard in good time".
    // Their late reports are not reconstructed. The audit log's
    // `backdatedSeconds` keeps that history.
    await queryRunner.query(
      `ALTER TABLE "time_entries" ADD "reportedLateSeconds" integer`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "time_entries" DROP COLUMN "reportedLateSeconds"`,
    );
  }
}
