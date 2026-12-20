import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { logger } from '../utils/logger';

/**
 * Migration safety analysis (#database-migrations).
 *
 * Migrations in `prisma/migrations/<timestamp>_<name>/migration.sql` are
 * hand-written SQL, including dollar-quoted trigger bodies, so naive
 * semicolon splitting is wrong. This module parses SQL correctly enough to
 * classify every statement, plan pending migrations against the applied set,
 * and decide which safety gates (fresh backup, explicit approval, rollback
 * script) must block an apply.
 */

export type DangerLevel = 'safe' | 'review' | 'dangerous';

export interface Finding {
  level: DangerLevel;
  statement: string;
  reason: string;
}

export interface MigrationFile {
  name: string;
  sql: string;
  downSql: string | null;
  checksum: string;
}

export interface MigrationAnalysis {
  name: string;
  checksum: string;
  statementCount: number;
  findings: Finding[];
  dangerousCount: number;
  reviewCount: number;
  hasRollback: boolean;
}

export interface GateDecision {
  ok: boolean;
  blockers: string[];
  warnings: string[];
  requiresApproval: boolean;
}

/** Removes `--` line comments and `/* *\/` block comments from a statement. */
export function stripSqlComments(statement: string): string {
  return statement
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Splits a migration body into statements. Understands:
 * - `--` line comments and `/* ... *\/` block comments
 * - single-quoted strings (including doubled escapes)
 * - dollar-quoted bodies (`$$ ... $$`, `$fn$ ... $fn$`) used by trigger SQL
 */
export function parseSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let dollarTag: string | null = null;
  let inLineComment = false;
  let blockCommentDepth = 0;
  let inSingleQuote = false;
  let i = 0;

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1] ?? '';

    if (inLineComment) {
      current += ch;
      if (ch === '\n') inLineComment = false;
      i += 1;
      continue;
    }
    if (blockCommentDepth > 0) {
      if (ch === '*' && next === '/') {
        current += '*/';
        blockCommentDepth -= 1;
        i += 2;
        continue;
      }
      current += ch;
      i += 1;
      continue;
    }
    if (inSingleQuote) {
      current += ch;
      if (ch === "'") inSingleQuote = false;
      i += 1;
      continue;
    }
    if (dollarTag) {
      if (sql.startsWith(dollarTag, i)) {
        current += dollarTag;
        i += dollarTag.length;
        dollarTag = null;
        continue;
      }
      current += ch;
      i += 1;
      continue;
    }

    if (ch === '-' && next === '-') {
      inLineComment = true;
      current += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      blockCommentDepth += 1;
      current += '/*';
      i += 2;
      continue;
    }
    if (ch === "'") {
      inSingleQuote = true;
      current += ch;
      i += 1;
      continue;
    }
    if (ch === '$') {
      const tag = /^\$[A-Za-z_0-9]*\$/.exec(sql.slice(i));
      if (tag) {
        dollarTag = tag[0];
        current += tag[0];
        i += tag[0].length;
        continue;
      }
    }
    if (ch === ';') {
      statements.push(current.trim());
      current = '';
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }

  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements.filter((statement) => stripSqlComments(statement).length > 0);
}

/** Classifies one SQL statement for migration risk. */
export function classifyStatement(statement: string): Finding {
  const body = stripSqlComments(statement).toLowerCase();

  if (/\bdrop\s+(table|schema|database)\b/.test(body)) {
    return { level: 'dangerous', statement, reason: 'drops a table, schema, or database (irreversible data loss)' };
  }
  if (/\btruncate\b/.test(body)) {
    return { level: 'dangerous', statement, reason: 'truncate removes all rows without a WHERE clause' };
  }
  if (/\bdrop\s+column\b/.test(body)) {
    return { level: 'dangerous', statement, reason: 'dropping a column destroys its data permanently' };
  }
  if (/\balter\s+column\b/.test(body) && /\btype\b/.test(body)) {
    return { level: 'dangerous', statement, reason: 'column type changes rewrite large tables and can lose data' };
  }
  if (/^\s*(delete|update)\b/.test(body) && !/\bwhere\b/.test(body)) {
    return { level: 'dangerous', statement, reason: 'unbounded DELETE/UPDATE rewrites every row in the table' };
  }

  if (/\bdrop\s+(index|constraint|trigger|function|view)\b/.test(body)) {
    return { level: 'review', statement, reason: 'drops a database object; confirm a re-create or rollback script exists' };
  }
  if (/\bcreate\s+or\s+replace\s+function\b/.test(body)) {
    return { level: 'review', statement, reason: 'replaces trigger/function behavior for existing writers' };
  }
  if (/\balter\s+table\b/.test(body)) {
    return { level: 'review', statement, reason: 'ALTER TABLE can lock or rewrite large tables; check table size before applying' };
  }
  return { level: 'safe', statement, reason: 'non-destructive statement' };
}

export function checksumOf(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/** Loads every migration directory, attaching the optional `down.sql` rollback script. */
export function loadMigrations(migrationsDir: string): MigrationFile[] {
  if (!existsSync(migrationsDir)) {
    logger.warn({ migrationsDir }, 'Migrations directory not found');
    return [];
  }
  const entries = readdirSync(migrationsDir)
    .filter((entry) => statSync(join(migrationsDir, entry)).isDirectory())
    .sort();
  const migrations: MigrationFile[] = [];
  for (const entry of entries) {
    const sqlPath = join(migrationsDir, entry, 'migration.sql');
    const downPath = join(migrationsDir, entry, 'down.sql');
    if (!existsSync(sqlPath)) continue;
    const sql = readFileSync(sqlPath, 'utf8');
    migrations.push({
      name: basename(entry),
      sql,
      downSql: existsSync(downPath) ? readFileSync(downPath, 'utf8') : null,
      checksum: checksumOf(sql),
    });
  }
  return migrations;
}

export function analyzeMigration(migration: { name: string; sql: string; downSql: string | null; checksum?: string }): MigrationAnalysis {
  const statements = parseSqlStatements(migration.sql);
  const findings = statements
    .map((statement) => classifyStatement(statement))
    .filter((finding) => finding.level !== 'safe');
  return {
    name: migration.name,
    checksum: migration.checksum ?? checksumOf(migration.sql),
    statementCount: statements.length,
    findings,
    dangerousCount: findings.filter((finding) => finding.level === 'dangerous').length,
    reviewCount: findings.filter((finding) => finding.level === 'review').length,
    hasRollback: migration.downSql !== null,
  };
}

/** Pending migrations in apply order: everything not yet recorded as applied. */
export function planPending(migrations: MigrationFile[], appliedNames: Set<string>): MigrationFile[] {
  return migrations.filter((migration) => !appliedNames.has(migration.name));
}

export interface GateOptions {
  backupOk: boolean;
  backupReason: string;
  approveDangerous: boolean;
}

/**
 * Evaluates the pre-apply gates:
 * - a fresh backup manifest must exist (unless explicitly forced),
 * - any dangerous statement requires explicit approval,
 * - any dangerous migration must ship a `down.sql` rollback script.
 */
export function evaluateGates(analyses: MigrationAnalysis[], options: GateOptions): GateDecision {
  const blockers: string[] = [];
  const warnings: string[] = [];

  if (!options.backupOk) {
    blockers.push(`backup-required: no fresh verified backup (${options.backupReason})`);
  }

  const dangerous = analyses.filter((analysis) => analysis.dangerousCount > 0);
  const requiresApproval = dangerous.length > 0;

  for (const analysis of dangerous) {
    if (!options.approveDangerous) {
      blockers.push(`approval-required: ${analysis.name} contains dangerous statements and --approve-dangerous was not given`);
    }
    if (!analysis.hasRollback) {
      blockers.push(`missing-rollback: ${analysis.name} contains dangerous statements but has no down.sql rollback script`);
    }
    warnings.push(
      `dangerous operations in ${analysis.name}: ${analysis.findings
        .filter((finding) => finding.level === 'dangerous')
        .map((finding) => finding.reason)
        .join('; ')}`
    );
  }

  for (const analysis of analyses) {
    if (analysis.reviewCount > 0 && !analysis.hasRollback) {
      warnings.push(`review operations in ${analysis.name} have no down.sql; rollback will be manual`);
    }
  }

  return { ok: blockers.length === 0, blockers, warnings, requiresApproval };
}
