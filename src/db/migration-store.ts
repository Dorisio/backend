import { Client } from 'pg';
import { logger } from '../utils/logger';

/**
 * Applied-migration bookkeeping. Uses a dedicated `schema_migrations` table so
 * the safety runner never mutates `_prisma_migrations` rows owned by
 * `prisma migrate`. Every migration is applied inside a transaction, and
 * PostgreSQL transactional DDL makes a failed migration roll back cleanly.
 */

export interface MigrationRecord {
  name: string;
  checksum: string;
  appliedAt: Date;
}

export interface MigrationStore {
  listApplied(): Promise<MigrationRecord[]>;
  applyInTransaction(migration: { name: string; checksum: string }, statements: string[]): Promise<void>;
  rollbackInTransaction(migration: { name: string }, statements: string[]): Promise<void>;
  close(): Promise<void>;
}

export function createMigrationStore(connectionString: string): MigrationStore {
  const client = new Client({ connectionString });
  let connected = false;

  const connect = async () => {
    if (!connected) {
      await client.connect();
      connected = true;
    }
  };

  const ensureTable = async () => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS "schema_migrations" (
        "name" TEXT PRIMARY KEY,
        "checksum" TEXT NOT NULL,
        "applied_at" TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
  };

  return {
    async listApplied() {
      await connect();
      await ensureTable();
      const result = await client.query<{ name: string; checksum: string; applied_at: Date }>(
        'SELECT name, checksum, applied_at FROM schema_migrations ORDER BY name DESC'
      );
      return result.rows.map((row) => ({ name: row.name, checksum: row.checksum, appliedAt: new Date(row.applied_at) }));
    },

    async applyInTransaction(migration, statements) {
      await connect();
      await ensureTable();
      try {
        await client.query('BEGIN');
        for (const statement of statements) {
          await client.query(statement);
        }
        await client.query('INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)', [
          migration.name,
          migration.checksum,
        ]);
        await client.query('COMMIT');
        logger.info({ migration: migration.name, statements: statements.length }, 'Applied migration');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        logger.error({ migration: migration.name, error: String(error) }, 'Migration failed and was rolled back');
        throw error;
      }
    },

    async rollbackInTransaction(migration, statements) {
      await connect();
      await ensureTable();
      try {
        await client.query('BEGIN');
        for (const statement of statements) {
          await client.query(statement);
        }
        await client.query('DELETE FROM schema_migrations WHERE name = $1', [migration.name]);
        await client.query('COMMIT');
        logger.info({ migration: migration.name, statements: statements.length }, 'Rolled back migration');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        logger.error({ migration: migration.name, error: String(error) }, 'Rollback failed and was rolled back');
        throw error;
      }
    },

    async close() {
      try {
        if (connected) await client.end();
      } catch (error) {
        logger.warn({ error: String(error) }, 'Error closing migration store connection');
      }
      connected = false;
    },
  };
}
