import { MigrationInterface, QueryRunner } from 'typeorm';

/** Per-member Expected daily hours; `NULL` inherits the Organisation's. */
export class AddMembershipExpectedDailyHours1791700000000 implements MigrationInterface {
  name = 'AddMembershipExpectedDailyHours1791700000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "memberships" ADD "expectedDailyHours" numeric(4,2)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "memberships" DROP COLUMN "expectedDailyHours"`,
    );
  }
}
