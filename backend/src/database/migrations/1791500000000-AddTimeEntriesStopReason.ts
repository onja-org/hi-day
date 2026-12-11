import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddTimeEntriesStopReason1791500000000 implements MigrationInterface {
  name = 'AddTimeEntriesStopReason1791500000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Nullable with no default: existing rows read as "stopped by the
    // person", since nothing recorded otherwise. The audit log keeps the
    // limit and allowed-apps stops for anyone who needs the history.
    await queryRunner.query(
      `ALTER TABLE "time_entries" ADD "stopReason" character varying(40)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "time_entries" DROP COLUMN "stopReason"`,
    );
  }
}
