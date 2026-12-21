export type ReportPeriod = 'daily' | 'weekly' | 'monthly';

export function parseReportPeriod(value: unknown): ReportPeriod | null {
  return value === 'daily' || value === 'weekly' || value === 'monthly' ? value : null;
}
