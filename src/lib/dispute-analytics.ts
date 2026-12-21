export const COMMON_DISPUTE_REASONS = [
  'fraudulent',
  'duplicate',
  'unrecognized',
  'product_not_received',
  'subscription_canceled',
  'product_unacceptable',
  'credit_not_processed',
  'general',
  'other',
] as const;

export type CommonDisputeReason = (typeof COMMON_DISPUTE_REASONS)[number];

export const DISPUTE_TREND_INTERVALS = ['day', 'week', 'month'] as const;
export type DisputeTrendInterval = (typeof DISPUTE_TREND_INTERVALS)[number];

export interface DisputeCreatorInfo {
  id: string;
  username: string;
  displayName: string | null;
}

export interface DisputeAnalyticsRecord {
  id: string;
  creatorId: string | null;
  amount: number;
  currency: string;
  reason: string;
  status: string;
  createdAt: Date;
  creator?: DisputeCreatorInfo | null;
}

export interface ReasonBreakdownItem {
  reason: string;
  count: number;
  percentage: number;
  totalAmount: number;
}

export interface CreatorBreakdownItem {
  creatorId: string | null;
  username: string | null;
  displayName: string | null;
  count: number;
  percentage: number;
  totalAmount: number;
  topReason: string | null;
}

export interface DisputeTrendPoint {
  period: string;
  count: number;
  totalAmount: number;
  byReason: Record<string, number>;
}

export interface SystemicDisputeAlert {
  type: 'dominant_reason' | 'creator_hotspot' | 'dispute_spike';
  severity: 'warning' | 'critical';
  message: string;
  reason?: string;
  creatorId?: string | null;
  count: number;
  percentage?: number;
}

export interface SystemicIssuesSummary {
  hasSystemicIssues: boolean;
  dominantReasons: ReasonBreakdownItem[];
  creatorHotspots: CreatorBreakdownItem[];
  recentSpike: {
    detected: boolean;
    latestPeriod: string | null;
    latestCount: number;
    baselineAverage: number;
  };
  alerts: SystemicDisputeAlert[];
}

export interface DisputeAnalyticsResult {
  totalDisputes: number;
  totalAmount: number;
  openDisputes: number;
  resolvedDisputes: number;
  byReason: ReasonBreakdownItem[];
  byCreator: CreatorBreakdownItem[];
  trends: DisputeTrendPoint[];
  systemicIssues: SystemicIssuesSummary;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function toPercentage(count: number, total: number): number {
  if (total <= 0) return 0;
  return round2((count / total) * 100);
}

/** Formats a UTC Date into a `day` (YYYY-MM-DD), `week` (Monday YYYY-MM-DD), or `month` (YYYY-MM) bucket key. */
export function formatTrendPeriod(date: Date, interval: DisputeTrendInterval): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  if (interval === 'month') {
    return `${year}-${month}`;
  }
  if (interval === 'week') {
    const utcDay = date.getUTCDay();
    const diffToMonday = utcDay === 0 ? -6 : 1 - utcDay;
    const monday = new Date(Date.UTC(year, date.getUTCMonth(), date.getUTCDate() + diffToMonday));
    const mYear = monday.getUTCFullYear();
    const mMonth = String(monday.getUTCMonth() + 1).padStart(2, '0');
    const mDay = String(monday.getUTCDate()).padStart(2, '0');
    return `${mYear}-${mMonth}-${mDay}`;
  }
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function computeDisputeAnalytics(
  disputes: DisputeAnalyticsRecord[],
  interval: DisputeTrendInterval = 'day'
): DisputeAnalyticsResult {
  const totalDisputes = disputes.length;
  let totalAmount = 0;
  let openDisputes = 0;
  let resolvedDisputes = 0;

  const reasonMap = new Map<string, { count: number; totalAmount: number }>();
  const creatorMap = new Map<
    string,
    {
      creatorId: string | null;
      username: string | null;
      displayName: string | null;
      count: number;
      totalAmount: number;
      reasonCounts: Map<string, number>;
    }
  >();
  const trendMap = new Map<
    string,
    { count: number; totalAmount: number; byReason: Record<string, number> }
  >();

  for (const dispute of disputes) {
    const amount = Number.isFinite(dispute.amount) ? dispute.amount : 0;
    totalAmount += amount;

    if (dispute.status === 'resolved' || dispute.status === 'dismissed') {
      resolvedDisputes += 1;
    } else {
      openDisputes += 1;
    }

    const reason = dispute.reason?.trim() || 'other';
    const reasonEntry = reasonMap.get(reason) ?? { count: 0, totalAmount: 0 };
    reasonEntry.count += 1;
    reasonEntry.totalAmount += amount;
    reasonMap.set(reason, reasonEntry);

    const creatorKey = dispute.creatorId ?? '__unassigned__';
    const creatorEntry = creatorMap.get(creatorKey) ?? {
      creatorId: dispute.creatorId ?? null,
      username: dispute.creator?.username ?? null,
      displayName: dispute.creator?.displayName ?? null,
      count: 0,
      totalAmount: 0,
      reasonCounts: new Map<string, number>(),
    };
    creatorEntry.count += 1;
    creatorEntry.totalAmount += amount;
    creatorEntry.reasonCounts.set(reason, (creatorEntry.reasonCounts.get(reason) ?? 0) + 1);
    creatorMap.set(creatorKey, creatorEntry);

    const period = formatTrendPeriod(dispute.createdAt, interval);
    const trendEntry = trendMap.get(period) ?? { count: 0, totalAmount: 0, byReason: {} };
    trendEntry.count += 1;
    trendEntry.totalAmount += amount;
    trendEntry.byReason[reason] = (trendEntry.byReason[reason] ?? 0) + 1;
    trendMap.set(period, trendEntry);
  }

  const byReason: ReasonBreakdownItem[] = Array.from(reasonMap.entries())
    .map(([reason, stats]) => ({
      reason,
      count: stats.count,
      percentage: toPercentage(stats.count, totalDisputes),
      totalAmount: round2(stats.totalAmount),
    }))
    .sort((a, b) => b.count - a.count || b.totalAmount - a.totalAmount || a.reason.localeCompare(b.reason));

  const byCreator: CreatorBreakdownItem[] = Array.from(creatorMap.values())
    .map((entry) => {
      let topReason: string | null = null;
      let topCount = -1;
      for (const [r, c] of entry.reasonCounts.entries()) {
        if (c > topCount) {
          topCount = c;
          topReason = r;
        }
      }
      return {
        creatorId: entry.creatorId,
        username: entry.username,
        displayName: entry.displayName,
        count: entry.count,
        percentage: toPercentage(entry.count, totalDisputes),
        totalAmount: round2(entry.totalAmount),
        topReason,
      };
    })
    .sort((a, b) => b.count - a.count || b.totalAmount - a.totalAmount);

  const trends: DisputeTrendPoint[] = Array.from(trendMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([period, stats]) => ({
      period,
      count: stats.count,
      totalAmount: round2(stats.totalAmount),
      byReason: stats.byReason,
    }));

  const systemicIssues = detectSystemicIssues(totalDisputes, byReason, byCreator, trends);

  return {
    totalDisputes,
    totalAmount: round2(totalAmount),
    openDisputes,
    resolvedDisputes,
    byReason,
    byCreator,
    trends,
    systemicIssues,
  };
}

function detectSystemicIssues(
  totalDisputes: number,
  byReason: ReasonBreakdownItem[],
  byCreator: CreatorBreakdownItem[],
  trends: DisputeTrendPoint[]
): SystemicIssuesSummary {
  const alerts: SystemicDisputeAlert[] = [];

  const dominantReasons = byReason.filter(
    (item) => item.count >= 2 && item.percentage >= 30
  );
  for (const item of dominantReasons) {
    const severity = item.percentage >= 50 ? 'critical' : 'warning';
    alerts.push({
      type: 'dominant_reason',
      severity,
      message: `Dispute reason "${item.reason}" accounts for ${item.percentage}% (${item.count}/${totalDisputes}) of disputes`,
      reason: item.reason,
      count: item.count,
      percentage: item.percentage,
    });
  }

  const creatorHotspots = byCreator.filter(
    (item) =>
      item.creatorId !== null &&
      (item.count >= 3 || (totalDisputes >= 3 && item.percentage >= 25))
  );
  for (const item of creatorHotspots) {
    const label = item.username ? `@${item.username}` : item.creatorId!;
    const severity = item.count >= 5 || item.percentage >= 50 ? 'critical' : 'warning';
    alerts.push({
      type: 'creator_hotspot',
      severity,
      message: `Creator ${label} has elevated dispute volume (${item.count} disputes, ${item.percentage}%)`,
      creatorId: item.creatorId,
      reason: item.topReason ?? undefined,
      count: item.count,
      percentage: item.percentage,
    });
  }

  let recentSpike = {
    detected: false,
    latestPeriod: null as string | null,
    latestCount: 0,
    baselineAverage: 0,
  };

  if (trends.length >= 2) {
    const latest = trends[trends.length - 1];
    const prior = trends.slice(0, -1);
    const priorAvg = prior.reduce((sum, p) => sum + p.count, 0) / prior.length;
    const detected = latest.count >= 2 && priorAvg > 0 && latest.count >= priorAvg * 2;
    recentSpike = {
      detected,
      latestPeriod: latest.period,
      latestCount: latest.count,
      baselineAverage: round2(priorAvg),
    };
    if (detected) {
      alerts.push({
        type: 'dispute_spike',
        severity: latest.count >= priorAvg * 3 ? 'critical' : 'warning',
        message: `Dispute spike detected in ${latest.period}: ${latest.count} disputes vs ${round2(priorAvg)} baseline average`,
        count: latest.count,
      });
    }
  }

  return {
    hasSystemicIssues: alerts.length > 0,
    dominantReasons,
    creatorHotspots,
    recentSpike,
    alerts,
  };
}
