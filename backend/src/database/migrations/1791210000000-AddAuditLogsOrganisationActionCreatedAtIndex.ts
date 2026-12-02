import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddAuditLogsOrganisationActionCreatedAtIndex1791210000000 implements MigrationInterface {
  name = 'AddAuditLogsOrganisationActionCreatedAtIndex1791210000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // audit_logs is the fastest-growing table (every start, stop and split
    // writes a row) and had no index but its primary key, so the manual
    // time edits report — organisationId, a set of actions, a createdAt
    // range, newest first — scanned the whole table. Leading with
    // organisationId also serves the purge's per-organisation delete.
    await queryRunner.query(
      `CREATE INDEX "IDX_audit_logs_organisationId_action_createdAt" ON "audit_logs" ("organisationId", "action", "createdAt")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX "IDX_audit_logs_organisationId_action_createdAt"`,
    );
  }
}
