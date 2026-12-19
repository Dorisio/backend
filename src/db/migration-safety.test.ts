import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  analyzeMigration,
  classifyStatement,
  evaluateGates,
  parseSqlStatements,
  planPending,
} from './migration-safety';

describe('parseSqlStatements', () => {
  it('keeps dollar-quoted trigger bodies as a single statement', () => {
    const sql = `
      CREATE OR REPLACE FUNCTION tip_guard() RETURNS TRIGGER AS $$
      BEGIN
        IF NEW.status = 'pending'; THEN RAISE EXCEPTION 'bad; state'; END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER "guard" AFTER INSERT ON "Tip" EXECUTE FUNCTION tip_guard();
    `;
    const statements = parseSqlStatements(sql);
    expect(statements).toHaveLength(2);
    expect(statements[0]).toContain('RAISE EXCEPTION');
    expect(statements[1]).toContain('CREATE TRIGGER');
  });

  it('ignores comment-only fragments and splits plain statements', () => {
    const statements = parseSqlStatements(`
      -- table creation for tips
      CREATE TABLE "Tip" ("id" TEXT PRIMARY KEY);
      /* block comment */
      CREATE INDEX "Tip_status_idx" ON "Tip"("status");
      -- trailing comment with no statement
    `);
    expect(statements).toHaveLength(2);
    expect(statements[0]).toContain('CREATE TABLE');
    expect(statements[1]).toContain('CREATE INDEX');
  });
});

describe('classifyStatement', () => {
  it('flags destructive operations as dangerous', () => {
    for (const statement of [
      'DROP TABLE "Tip";',
      'DROP SCHEMA public CASCADE;',
      'TRUNCATE TABLE "Tip";',
      'ALTER TABLE "Tip" DROP COLUMN "legacy";',
      'ALTER TABLE "Tip" ALTER COLUMN "amount" TYPE TEXT;',
      'DELETE FROM "Tip";',
      'UPDATE "Tip" SET status = \'failed\';',
    ]) {
      expect(classifyStatement(statement).level).toBe('dangerous');
    }
  });

  it('flags review-worthy operations and passes safe ones', () => {
    expect(classifyStatement('ALTER TABLE "Tip" DROP CONSTRAINT IF EXISTS "Tip_status_check";').level).toBe('review');
    expect(classifyStatement('CREATE OR REPLACE FUNCTION tip_guard() RETURNS TRIGGER AS $$ BEGIN RETURN NEW; END; $$ LANGUAGE plpgsql;').level).toBe('review');
    expect(classifyStatement('ALTER TABLE "Wallet" ADD COLUMN "balanceVersion" INTEGER NOT NULL DEFAULT 0;').level).toBe('review');
    expect(classifyStatement('CREATE TABLE "PayoutStatusLog" ("id" TEXT NOT NULL);').level).toBe('safe');
    expect(classifyStatement('UPDATE "Tip" SET status = \'failed\' WHERE "id" = \'1\';').level).toBe('safe');
  });
});

describe('analyzeMigration and gates', () => {
  const dangerousMigration = {
    name: '20261219000000_drop_legacy',
    sql: 'ALTER TABLE "Tip" DROP COLUMN "legacy"; CREATE INDEX "i" ON "Tip"("status");',
    downSql: 'ALTER TABLE "Tip" ADD COLUMN "legacy" TEXT;',
  };
  const safeMigration = {
    name: '20261220000000_add_index',
    sql: 'ALTER TABLE "Wallet" ADD COLUMN "note" TEXT; CREATE INDEX "Tip_created_idx" ON "Tip"("createdAt");',
    downSql: null,
  };

  it('counts findings and rollback availability per migration', () => {
    const analysis = analyzeMigration(dangerousMigration);
    expect(analysis.statementCount).toBe(2);
    expect(analysis.dangerousCount).toBe(1);
    expect(analysis.hasRollback).toBe(true);

    const safe = analyzeMigration(safeMigration);
    expect(safe.statementCount).toBe(2);
    expect(safe.dangerousCount).toBe(0);
    expect(safe.reviewCount).toBe(1);
    expect(safe.hasRollback).toBe(false);
  });

  it('plans only migrations missing from the applied set', () => {
    const files = [
      { ...safeMigration, checksum: 'b' },
      { ...dangerousMigration, checksum: 'a' },
    ];
    const pending = planPending(files as never, new Set(['20261220000000_add_index']));
    expect(pending.map((migration) => migration.name)).toEqual(['20261219000000_drop_legacy']);
  });

  it('blocks dangerous migrations without backup or approval', () => {
    const gates = evaluateGates([analyzeMigration(dangerousMigration)], {
      backupOk: false,
      backupReason: 'no backup artifact found',
      approveDangerous: false,
    });
    expect(gates.ok).toBe(false);
    expect(gates.blockers.join(' ')).toContain('backup-required');
    expect(gates.blockers.join(' ')).toContain('approval-required');
    expect(gates.requiresApproval).toBe(true);
  });

  it('still blocks a dangerous migration lacking down.sql even when approved', () => {
    const gates = evaluateGates([analyzeMigration({ ...dangerousMigration, downSql: null })], {
      backupOk: true,
      backupReason: 'fresh backup present',
      approveDangerous: true,
    });
    expect(gates.ok).toBe(false);
    expect(gates.blockers.join(' ')).toContain('missing-rollback');
  });

  it('approves gated migrations once backup and approval are satisfied', () => {
    const gates = evaluateGates([analyzeMigration(dangerousMigration), analyzeMigration(safeMigration)], {
      backupOk: true,
      backupReason: 'fresh backup present',
      approveDangerous: true,
    });
    expect(gates.ok).toBe(true);
    expect(gates.warnings.join(' ')).toContain('dangerous operations in 20261219000000_drop_legacy');
    expect(gates.warnings.join(' ')).toContain('review operations in 20261220000000_add_index');
  });
});

describe('repository migration corpus', () => {
  it('parses the committed trigger-guard migration without splitting its function body', () => {
    const sql = readFileSync(
      resolve(__dirname, '../../prisma/migrations/20260926120000_tip_concurrency_guards/migration.sql'),
      'utf8'
    );
    const statements = parseSqlStatements(sql);
    expect(statements.length).toBeGreaterThanOrEqual(4);
    const guard = statements.find((statement) => statement.includes('tip_enforce_status_transition'));
    expect(guard).toBeTruthy();
    // The constraint drop is paired with a re-add, so it is review-level, not dangerous.
    expect(classifyStatement(guard ?? '').level).toBe('review');
    for (const statement of statements) {
      expect(classifyStatement(statement).level).not.toBe('dangerous');
    }
  });
});
