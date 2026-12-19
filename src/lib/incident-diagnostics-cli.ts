import { runDiagnostics } from './incident-diagnostics';
import { logger } from '../utils/logger';

/**
 * CLI entry for `pnpm diagnostics` (scripts/diagnose-incident.ts shim).
 * Runs the automated initial diagnostics against DIAGNOSTICS_BASE_URL and,
 * when DIAGNOSTICS_LOG_FILE points at recent application logs, analyses them
 * too. Prints a human summary (or --json for machines) and exits 2 when a
 * critical finding is present so pipelines can gate on it.
 */

async function main(): Promise<number> {
  const baseUrl = process.env.DIAGNOSTICS_BASE_URL ?? 'http://localhost:3000';
  const report = await runDiagnostics({
    baseUrl,
    logFilePath: process.env.DIAGNOSTICS_LOG_FILE,
  });

  if (process.argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.ok ? 0 : 2;
  }

  process.stdout.write(`Diagnostics for ${report.baseUrl} at ${report.generatedAt}\n`);
  for (const check of report.checks) {
    process.stdout.write(`- ${check.ok ? 'PASS' : 'FAIL'} ${check.name}: ${check.detail}\n`);
  }
  process.stdout.write(
    `- metrics: 5xx=${report.metrics.requests5xx} 429=${report.metrics.requests429} paymentFailures=${report.metrics.paymentFailures} poolWaiting=${report.metrics.dbPoolWaitingClients}\n`
  );
  if (report.logAnalysis) {
    process.stdout.write(
      `- logs: lines=${report.logAnalysis.totalLines} errors=${report.logAnalysis.errorLines} fatal=${report.logAnalysis.fatalLines} topCodes=${report.logAnalysis.topErrorCodes
        .map((entry) => `${entry.code}x${entry.count}`)
        .join(',')}\n`
    );
  }
  if (report.findings.length === 0) {
    process.stdout.write('No findings; all initial checks passed.\n');
  }
  for (const finding of report.findings) {
    process.stdout.write(`[${finding.severity.toUpperCase()}] ${finding.summary}\n  runbook: ${finding.runbook.url}\n`);
  }
  logger.info({ baseUrl, ok: report.ok, findings: report.findings.length }, 'Incident diagnostics completed');
  return report.ok ? 0 : 2;
}

const invokedDirectly = process.argv[1] && process.argv[1].includes('diagnose-incident');
if (invokedDirectly) {
  main()
    .then((code) => process.exit(code))
    .catch((error) => {
      logger.error({ error: String(error) }, 'Incident diagnostics crashed');
      process.exit(1);
    });
}

export { main as runDiagnosticsCli };
