import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  analyzeMigration,
  loadMigrations,
  parseSqlStatements,
  planPending,
} from './migration-safety';

const MIGRATIONS_DIR = resolve(process.cwd(), 'prisma', 'migrations');

/**
 * Integration coverage for the migration system (#396): loads the real
 * migrations from prisma/migrations/ and verifies the folder is initialized,
 * schema changes are versioned in apply order, the runner can plan an apply
 * and a rollback, and dangerous statements ship a down.sql rollback script.
 */
describe('database migration system', () => {
  const migrations = loadMigrations(MIGRATIONS_DIR);
  const names = migrations.map((migration) => migration.name);

  it('has an initialized migrations folder with versioned schema changes', () => {
    expect(migrations.length).toBeGreaterThan(0);
    expect(new Set(names).size).toBe(names.length);
    // Timestamp-prefixed directories are the apply order.
    expect([...names].sort()).toEqual(names);
    for (const migration of migrations) {
      expect(migration.name).toMatch(/^\d{14}_[a-z0-9_]+$/);
      expect(migration.sql.trim().length).toBeGreaterThan(0);
      expect(migration.checksum).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  it('parses every migration into executable statements', () => {
    for (const migration of migrations) {
      const statements = parseSqlStatements(migration.sql);
      expect(statements.length, migration.name).toBeGreaterThan(0);
      for (const statement of statements) {
        expect(statement.trim().length, migration.name).toBeGreaterThan(0);
      }
    }
  });

  it('plans the full apply sequence when nothing is applied and an empty plan once all are', () => {
    expect(planPending(migrations, new Set())).toHaveLength(migrations.length);
    expect(planPending(migrations, new Set(names))).toHaveLength(0);

    const applied = new Set(names.slice(0, 1));
    const pending = planPending(migrations, applied);
    expect(pending).toHaveLength(names.length - 1);
    expect(pending[0].name).toBe(names[1]);
  });

  it('marks a rolled-back migration as pending again', () => {
    const applied = new Set(names);
    applied.delete(names[0]);
    expect(planPending(migrations, applied).map((migration) => migration.name)).toEqual([
      names[0],
    ]);
  });

  it('ships a rollback script for every dangerous migration', () => {
    const dangerous = migrations.filter(
      (migration) => analyzeMigration(migration).dangerousCount > 0
    );
    for (const migration of dangerous) {
      expect(
        migration.downSql,
        `${migration.name} contains dangerous statements but has no down.sql`
      ).not.toBeNull();
    }
  });
});
