import { logger } from '../utils/logger';

/**
 * Best-effort alerts for dangerous migration operations. Always emits a
 * structured error log (picked up by centralized logging / log alerting) and,
 * when `ALERTMANAGER_SLACK_WEBHOOK_URL` is configured (docs/MONITORING.md),
 * posts a card to the shared Slack channel used by the warning alert route.
 */

export interface DangerousOperationAlert {
  migration: string;
  findings: Array<{ level: string; reason: string }>;
  action: 'blocked' | 'approved' | 'applied' | 'rolled-back';
}

export async function alertDangerousOperations(alert: DangerousOperationAlert): Promise<void> {
  logger.error(
    {
      event: 'migration_dangerous_operation',
      migration: alert.migration,
      action: alert.action,
      findings: alert.findings,
    },
    'Dangerous migration operation detected'
  );

  const webhook = process.env.ALERTMANAGER_SLACK_WEBHOOK_URL;
  if (!webhook) return;
  const lines = alert.findings.map((finding) => `• [${finding.level}] ${finding.reason}`).join('\n');
  const text = `:warning: *Migration safety* — ${alert.migration} (${alert.action})\n${lines}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5_000);
  try {
    const response = await fetch(webhook, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
      signal: controller.signal,
    });
    if (!response.ok) {
      logger.warn({ status: response.status }, 'Dangerous-operation Slack alert failed');
    }
  } catch (error) {
    logger.warn({ error: String(error) }, 'Dangerous-operation Slack alert could not be delivered');
  } finally {
    clearTimeout(timeout);
  }
}
