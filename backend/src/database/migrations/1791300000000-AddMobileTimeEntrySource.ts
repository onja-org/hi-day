import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddMobileTimeEntrySource1791300000000 implements MigrationInterface {
  name = 'AddMobileTimeEntrySource1791300000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Only adds the value, so it is safe inside the migration's transaction
    // (see AddManualTimeEntrySource).
    await queryRunner.query(
      `ALTER TYPE "TimeEntrySource" ADD VALUE IF NOT EXISTS 'mobile'`,
    );
  }

  public async down(): Promise<void> {
    // One-way, like AddManualTimeEntrySource: Postgres can't drop a single
    // enum value, and rebuilding the type isn't worth it for a rollback.
  }
}
