import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Records when the "booking email failed for good" alert was sent, so it is
 * sent once per failure (never once per retry). Reset when the email is replayed.
 */
export class AddIngestedEmailFailureAlertedAt1787300000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "ingested_emails" ADD "failureAlertedAt" TIMESTAMP WITH TIME ZONE`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "ingested_emails" DROP COLUMN "failureAlertedAt"`);
  }
}
