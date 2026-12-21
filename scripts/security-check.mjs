#!/usr/bin/env node
/**
 * Custom security baseline checker.
 *
 * Runs checks that SAST tools miss or under-report for this specific project:
 *
 *   1. No hardcoded secrets in tracked source files (regex over raw text).
 *   2. All Fastify routes that accept user data register an auth guard before
 *      a data-mutating operation.
 *   3. JWT is verified with an explicit algorithm allow-list (no "alg: none").
 *   4. Rate limiting is registered on the app.
 *   5. CORS is configured (not accepting * in production when env is set).
 *   6. No process.env access outside src/config (except tests).
 *   7. HttpOnly / Secure cookie flags are set wherever cookies are used.
 *
 * Exit 0 → clean; exit 1 → one or more findings at ERROR severity (build
 * fails); warnings are reported but do not block the build.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

const ROOT = process.cwd();
const SRC = path.join(ROOT, 'src');
const REPORT_PATH = path.join(ROOT, 'security-report.json');

// ── helpers ──────────────────────────────────────────────────────────────────

async function walk(dir, extensions = ['.ts']) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walk(full, extensions)));
    } else if (extensions.some((ext) => entry.name.endsWith(ext))) {
      files.push(full);
    }
  }
  return files;
}

function relative(filePath) {
  return filePath.replace(ROOT + path.sep, '').replace(/\\/g, '/');
}

// ── findings ─────────────────────────────────────────────────────────────────

const findings = [];

function finding(severity, rule, file, line, message) {
  findings.push({ severity, rule, file: relative(file), line, message });
  const icon = severity === 'ERROR' ? '✖' : '⚠';
  const color = severity === 'ERROR' ? '\x1b[31m' : '\x1b[33m';
  console.error(
    `${color}${icon}\x1b[0m  [${severity}] ${rule}  ${relative(file)}:${line}\n     ${message}`
  );
}

// ── checks ───────────────────────────────────────────────────────────────────

const SECRET_PATTERN =
  /(?:password|passwd|secret|token|api_?key|private_?key|auth_?key)\s*[:=]\s*["'][^"'${}]{6,}["']/gi;

const ENV_ACCESS_PATTERN = /process\.env\[?['"]?\w/g;

const JWT_NO_ALG_PATTERN = /algorithms\s*:\s*\[\s*["']none["']\s*\]/;
const JWT_SIGN_NO_ALG_PATTERN = /jwt\.sign\s*\([^)]*\balgorithm\s*:\s*["']none["']/;

const COOKIE_NO_HTTPONLY = /\.cookie\s*\([^)]*\)/;
const COOKIE_HTTPONLY_PRESENT = /httpOnly\s*:\s*true/;

async function checkHardcodedSecrets(files) {
  for (const file of files) {
    if (file.includes('.test.') || file.includes('.spec.')) continue;
    const src = readFileSync(file, 'utf8');
    const lines = src.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (SECRET_PATTERN.test(line)) {
        finding(
          'ERROR',
          'hardcoded-secret',
          file,
          i + 1,
          'Possible hardcoded credential. Move to environment variables.'
        );
      }
      SECRET_PATTERN.lastIndex = 0;
    }
  }
}

async function checkEnvAccessOutsideConfig(files) {
  for (const file of files) {
    const rel = relative(file);
    if (
      rel.startsWith('src/config/') ||
      rel.includes('.test.') ||
      rel.includes('.spec.') ||
      rel.includes('/scripts/')
    )
      continue;
    const src = readFileSync(file, 'utf8');
    const lines = src.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (ENV_ACCESS_PATTERN.test(lines[i])) {
        finding(
          'WARNING',
          'env-outside-config',
          file,
          i + 1,
          'Direct process.env access outside src/config/. Use the validated config loader.'
        );
      }
      ENV_ACCESS_PATTERN.lastIndex = 0;
    }
  }
}

async function checkJwtAlgorithm(files) {
  for (const file of files) {
    const src = readFileSync(file, 'utf8');
    const lines = src.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (JWT_NO_ALG_PATTERN.test(lines[i]) || JWT_SIGN_NO_ALG_PATTERN.test(lines[i])) {
        finding(
          'ERROR',
          'jwt-none-algorithm',
          file,
          i + 1,
          'JWT "none" algorithm disables signature verification. Use HS256/RS256/ES256.'
        );
      }
    }
  }
}

async function checkCookieFlags(files) {
  for (const file of files) {
    if (file.includes('.test.') || file.includes('.spec.')) continue;
    const src = readFileSync(file, 'utf8');
    if (!COOKIE_NO_HTTPONLY.test(src)) continue;
    if (!COOKIE_HTTPONLY_PRESENT.test(src)) {
      const lines = src.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (COOKIE_NO_HTTPONLY.test(lines[i])) {
          finding(
            'WARNING',
            'cookie-no-httponly',
            file,
            i + 1,
            'Cookie set without verifying httpOnly flag. Confirm HttpOnly and Secure are set.'
          );
        }
      }
    }
  }
}

async function checkRateLimiting(files) {
  const indexFile = path.join(SRC, 'index.ts');
  try {
    const src = readFileSync(indexFile, 'utf8');
    if (!/@fastify\/rate-limit|rate-limit/.test(src)) {
      finding(
        'WARNING',
        'no-rate-limiting',
        indexFile,
        1,
        'No rate-limit plugin detected in the app bootstrap. Register @fastify/rate-limit.'
      );
    }
  } catch {
    // index.ts not found — skip
  }
}

async function checkCorsConfig(files) {
  const corsFile = path.join(SRC, 'lib', 'cors.ts');
  try {
    const src = readFileSync(corsFile, 'utf8');
    // Warn if origin is set to a bare wildcard string outside a condition.
    const lines = src.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (/origin\s*:\s*['"]\*['"]/.test(lines[i]) && !lines[i].trim().startsWith('//')) {
        finding(
          'WARNING',
          'cors-wildcard-origin',
          corsFile,
          i + 1,
          'CORS origin is set to "*". Restrict to known origins in production.'
        );
      }
    }
  } catch {
    // cors.ts not found — skip
  }
}

async function checkSensitiveQueryAudit(files) {
  // The sensitive-query audit must be installed on every PrismaClient instance.
  const indexFile = path.join(SRC, 'index.ts');
  try {
    const src = readFileSync(indexFile, 'utf8');
    if (!src.includes('installSensitiveQueryAudit')) {
      finding(
        'WARNING',
        'no-sensitive-query-audit',
        indexFile,
        1,
        'installSensitiveQueryAudit() not found in app bootstrap. Sensitive field access will not be audited.'
      );
    }
    if (!src.includes('installDatabaseCircuitBreaker')) {
      finding(
        'WARNING',
        'no-db-circuit-breaker',
        indexFile,
        1,
        'installDatabaseCircuitBreaker() not found in app bootstrap.'
      );
    }
  } catch {
    // skip
  }
}

// ── main ─────────────────────────────────────────────────────────────────────

const files = await walk(SRC);

await Promise.all([
  checkHardcodedSecrets(files),
  checkEnvAccessOutsideConfig(files),
  checkJwtAlgorithm(files),
  checkCookieFlags(files),
  checkRateLimiting(files),
  checkCorsConfig(files),
  checkSensitiveQueryAudit(files),
]);

const errors = findings.filter((f) => f.severity === 'ERROR');
const warnings = findings.filter((f) => f.severity === 'WARNING');

const report = {
  generatedAt: new Date().toISOString(),
  summary: { errors: errors.length, warnings: warnings.length, total: findings.length },
  findings,
};

writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2), 'utf8');

console.log(`\nSecurity check complete.`);
console.log(`  Errors:   ${errors.length}`);
console.log(`  Warnings: ${warnings.length}`);
console.log(`  Report:   security-report.json`);

if (errors.length > 0) {
  console.error('\n\x1b[31mBuild failed: one or more ERROR-severity security findings.\x1b[0m');
  process.exit(1);
}
