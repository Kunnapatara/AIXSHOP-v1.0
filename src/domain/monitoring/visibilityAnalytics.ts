import {
  VisibilityMetricRecord,
  VisibilityObservationHistoryRecord,
} from './aiVisibilityTypes';

export interface VisibilityDailyTrendPoint {
  date: string;
  brandMentions: number;
  productMentions: number;
  websiteClicks: number;
  totalMentions: number;
  avgPositionRank: number | null;
}

export interface VisibilityTopicSummary {
  promptOrTopic: string;
  platforms: string[];
  brandMentions: number;
  productMentions: number;
  websiteClicks: number;
  bestPositionRank: number | null;
  latestObservedDate: string;
  citationUrls: string[];
}

export interface VisibilityCitationSummary {
  citationUrl: string;
  platforms: string[];
  mentionCount: number;
  latestObservedDate: string;
}

export interface VisibilityTrendAnalytics {
  hasData: boolean;
  externalMonitorStatus: 'not_connected' | 'configured';
  externalMonitorNotice: string;
  totalObservationsCount: number;
  dateRange: { start: string | null; end: string | null };
  mentionDeltaRecentVsPrior: {
    recentWindowDays: number;
    recentMentions: number;
    priorMentions: number;
    delta: number;
    deltaPercent: number | null;
  };
  dailyTimeline: VisibilityDailyTrendPoint[];
  trackedPrompts: VisibilityTopicSummary[];
  citedSources: VisibilityCitationSummary[];
  recentHistoryCount: number;
}

export interface AiVisibilityMonitorAdapter {
  readonly adapterName: string;
  getStatus(): {
    status: 'not_connected' | 'configured';
    providerName: string;
    supportsAutomatedProbing: boolean;
    message: string;
  };
}

export class DefaultUnconnectedVisibilityMonitorAdapter implements AiVisibilityMonitorAdapter {
  public readonly adapterName = 'Automated AI Search Monitor';

  getStatus() {
    return {
      status: 'not_connected' as const,
      providerName: 'none',
      supportsAutomatedProbing: false,
      message:
        'Automated AI platform citation polling is not connected. Metrics reflect only verified merchant CSV uploads and explicitly recorded manual observations.',
    };
  }
}

export function computeVisibilityTrendAnalytics(
  observations: VisibilityMetricRecord[],
  history: VisibilityObservationHistoryRecord[] = []
): VisibilityTrendAnalytics {
  const monitorStatus = new DefaultUnconnectedVisibilityMonitorAdapter().getStatus();

  if (!observations || observations.length === 0) {
    return {
      hasData: false,
      externalMonitorStatus: monitorStatus.status,
      externalMonitorNotice: monitorStatus.message,
      totalObservationsCount: 0,
      dateRange: { start: null, end: null },
      mentionDeltaRecentVsPrior: {
        recentWindowDays: 7,
        recentMentions: 0,
        priorMentions: 0,
        delta: 0,
        deltaPercent: null,
      },
      dailyTimeline: [],
      trackedPrompts: [],
      citedSources: [],
      recentHistoryCount: history.length,
    };
  }

  const dailyMap = new Map<
    string,
    { brand: number; product: number; clicks: number; ranks: number[] }
  >();
  const topicMap = new Map<
    string,
    {
      platforms: Set<string>;
      brand: number;
      product: number;
      clicks: number;
      ranks: number[];
      latestDate: string;
      citations: Set<string>;
    }
  >();
  const citationMap = new Map<
    string,
    { platforms: Set<string>; count: number; latestDate: string }
  >();

  const sortedDates: string[] = [];

  for (const obs of observations) {
    const date = obs.observationDate;
    sortedDates.push(date);
    const dEntry = dailyMap.get(date) || { brand: 0, product: 0, clicks: 0, ranks: [] };
    dEntry.brand += Number(obs.brandMentions || 0);
    dEntry.product += Number(obs.productMentions || 0);
    dEntry.clicks += Number(obs.websiteClicks || 0);
    if (typeof obs.positionRank === 'number' && Number.isFinite(obs.positionRank)) {
      dEntry.ranks.push(obs.positionRank);
    }
    dailyMap.set(date, dEntry);

    const topicKey = (obs.discoveryTopic || '').trim();
    if (topicKey) {
      const tEntry = topicMap.get(topicKey) || {
        platforms: new Set<string>(),
        brand: 0,
        product: 0,
        clicks: 0,
        ranks: [],
        latestDate: date,
        citations: new Set<string>(),
      };
      tEntry.platforms.add(obs.platform);
      tEntry.brand += Number(obs.brandMentions || 0);
      tEntry.product += Number(obs.productMentions || 0);
      tEntry.clicks += Number(obs.websiteClicks || 0);
      if (typeof obs.positionRank === 'number' && Number.isFinite(obs.positionRank)) {
        tEntry.ranks.push(obs.positionRank);
      }
      if (date > tEntry.latestDate) tEntry.latestDate = date;
      if (obs.citationUrl && obs.citationUrl.trim()) {
        tEntry.citations.add(obs.citationUrl.trim());
      }
      topicMap.set(topicKey, tEntry);
    }

    if (obs.citationUrl && obs.citationUrl.trim()) {
      const url = obs.citationUrl.trim();
      const cEntry = citationMap.get(url) || {
        platforms: new Set<string>(),
        count: 0,
        latestDate: date,
      };
      cEntry.platforms.add(obs.platform);
      cEntry.count += Number(obs.brandMentions || 0) + Number(obs.productMentions || 0) || 1;
      if (date > cEntry.latestDate) cEntry.latestDate = date;
      citationMap.set(url, cEntry);
    }
  }

  sortedDates.sort();
  const dailyTimeline: VisibilityDailyTrendPoint[] = Array.from(dailyMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, val]) => ({
      date,
      brandMentions: val.brand,
      productMentions: val.product,
      websiteClicks: val.clicks,
      totalMentions: val.brand + val.product,
      avgPositionRank:
        val.ranks.length > 0
          ? Number((val.ranks.reduce((s, r) => s + r, 0) / val.ranks.length).toFixed(1))
          : null,
    }));

  // Compute recent vs prior window delta across available daily points
  const midpoint = Math.floor(dailyTimeline.length / 2);
  const priorSlice = dailyTimeline.length > 1 ? dailyTimeline.slice(0, midpoint) : [];
  const recentSlice = dailyTimeline.length > 1 ? dailyTimeline.slice(midpoint) : dailyTimeline;
  const priorMentions = priorSlice.reduce((s, d) => s + d.totalMentions, 0);
  const recentMentions = recentSlice.reduce((s, d) => s + d.totalMentions, 0);
  const delta = recentMentions - priorMentions;
  const deltaPercent =
    priorMentions > 0 ? Math.round((delta / priorMentions) * 100) : null;

  const trackedPrompts: VisibilityTopicSummary[] = Array.from(topicMap.entries())
    .map(([promptOrTopic, val]) => ({
      promptOrTopic,
      platforms: Array.from(val.platforms),
      brandMentions: val.brand,
      productMentions: val.product,
      websiteClicks: val.clicks,
      bestPositionRank: val.ranks.length > 0 ? Math.min(...val.ranks) : null,
      latestObservedDate: val.latestDate,
      citationUrls: Array.from(val.citations),
    }))
    .sort((a, b) => b.brandMentions + b.productMentions - (a.brandMentions + a.productMentions));

  const citedSources: VisibilityCitationSummary[] = Array.from(citationMap.entries())
    .map(([citationUrl, val]) => ({
      citationUrl,
      platforms: Array.from(val.platforms),
      mentionCount: val.count,
      latestObservedDate: val.latestDate,
    }))
    .sort((a, b) => b.mentionCount - a.mentionCount);

  return {
    hasData: true,
    externalMonitorStatus: monitorStatus.status,
    externalMonitorNotice: monitorStatus.message,
    totalObservationsCount: observations.length,
    dateRange: {
      start: sortedDates[0] || null,
      end: sortedDates[sortedDates.length - 1] || null,
    },
    mentionDeltaRecentVsPrior: {
      recentWindowDays: recentSlice.length,
      recentMentions,
      priorMentions,
      delta,
      deltaPercent,
    },
    dailyTimeline,
    trackedPrompts,
    citedSources,
    recentHistoryCount: history.length,
  };
}
