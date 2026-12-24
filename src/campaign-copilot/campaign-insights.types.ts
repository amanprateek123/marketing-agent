/**
 * Contracts for Copilot "Queries" mode — asking questions about campaigns that
 * already ran, as opposed to planning a new one.
 *
 * The deliberate split here: the CAMPAIGN IS RESOLVED DETERMINISTICALLY in
 * TypeScript, never by the model. The resolved context is returned alongside
 * the answer so the UI can show exactly which campaign, ad sets and ads were
 * read — the operator can see the model was pointed at the right thing before
 * they trust a word of the answer.
 */

export type InsightsResolutionMethod =
  | 'explicit_selection'
  | 'name_match'
  | 'only_candidate'
  | 'unresolved';

/** Null means not recorded, never zero. */
export interface InsightsCostMetrics {
  clicks: number | null;
  cpc: number | null;
  cpm: number | null;
  /** Null when there are no conversions to divide by. */
  cpa: number | null;
}

export interface InsightsFunnelMetrics {
  addToCart: number | null;
  initiateCheckout: number | null;
  landingPageView: number | null;
}

/** The rest of what sync keeps from Meta, recorded the same way at every level. */
export interface InsightsDetailMetrics {
  reach: number | null;
  aov: number | null;
  linkClicks: number | null;
  costPerLinkClick: number | null;
  costPerLandingPageView: number | null;
  costPerAddToCart: number | null;
  costPerCheckout: number | null;
  outboundClicks: number | null;
  uniqueClicks: number | null;
  uniqueLinkClicks: number | null;
  uniqueOutboundClicks: number | null;
  /** Average seconds watched per play. */
  videoAvgSeconds: number | null;
  video30s: number | null;
  thruplay: number | null;
  /** ThruPlays as a percentage of impressions. */
  thruplayRate: number | null;
  videoP25: number | null;
  videoP50: number | null;
  videoP75: number | null;
  videoP95: number | null;
  videoP100: number | null;
  qualityRanking: string | null;
  engagementRanking: string | null;
  conversionRanking: string | null;
}

/** Who an ad set was aimed at, names only. Null when targeting was not synced. */
export type InsightsTargeting = Record<string, string | string[] | boolean>;

/** An ad's most recent week, to read against its lifetime figures. */
export interface InsightsLastWeek {
  from: string | null;
  to: string | null;
  spend: number | null;
  impressions: number | null;
  clicks: number | null;
  ctr: number | null;
  conversions: number | null;
  revenue: number | null;
  cpa: number | null;
}

export interface InsightsAdSnapshot
  extends InsightsCostMetrics, InsightsFunnelMetrics, InsightsDetailMetrics {
  id: string;
  name: string;
  status: string;
  format: string | null;
  hookStyle: string | null;
  spend: number;
  revenue: number | null;
  roas: number | null;
  ctr: number | null;
  cvr: number | null;
  conversions: number;
  impressions: number;
  frequency: number | null;
  /** Video-only; null for static creatives so "no data" never reads as zero. */
  holdRate: number | null;
  hookRate: number | null;
  creativeTitle: string | null;
  /** Truncated ad copy. */
  creativeBody: string | null;
  creativeCta: string | null;
  thumbnailUrl: string | null;
  last7d: InsightsLastWeek | null;
}

export interface InsightsAdSetSnapshot
  extends InsightsCostMetrics, InsightsFunnelMetrics, InsightsDetailMetrics {
  id: string;
  name: string;
  status: string;
  optimizationGoal: string | null;
  audienceType: string | null;
  targeting: InsightsTargeting | null;
  dailyBudget: number | null;
  spend: number;
  revenue: number | null;
  roas: number | null;
  ctr: number | null;
  cvr: number | null;
  conversions: number;
  impressions: number;
  frequency: number | null;
  ads: InsightsAdSnapshot[];
}

/** One segment inside a breakdown — an age bucket, an hour, a placement. */
export interface InsightsBreakdownRow {
  /** Human-readable segment label, e.g. "25-34 female" or "monday". */
  segment: string;
  spend: number;
  impressions: number;
  clicks: number;
  ctr: number | null;
  conversions: number;
  /** Null when Meta returned no trusted revenue for this segment. */
  revenue: number | null;
  cpa: number | null;
  roas: number | null;
}

/**
 * Performance split along one dimension. Deep-sync already stores these per
 * campaign; without them the analyst can only see totals and has to answer
 * "which age group buys?" or "what time converts?" with nothing at all.
 */
export interface InsightsBreakdown {
  /** age_gender | placement | region | country | hourly | dow | creative copy. */
  dimension: string;
  /** Insights window these rows cover, e.g. "last_30d". */
  window: string;
  /** When Meta was last read for this dimension, so stale splits are visible. */
  fetchedAt: string | null;
  /** Segments carried, highest spend first. */
  rows: InsightsBreakdownRow[];
  /** Set when lower-spend segments were dropped to keep the payload small. */
  omittedSegments: number;
}

export interface InsightsCampaignSnapshot
  extends InsightsCostMetrics, InsightsFunnelMetrics, InsightsDetailMetrics {
  campaignId: string;
  metaCampaignId: string | null;
  metaAccountId: string | null;
  currency: string | null;
  name: string;
  status: string;
  /** 'manual' campaigns are read-only: Meridian can diagnose, never change. */
  source: string;
  objective: string | null;
  productName: string | null;
  dailyBudget: number | null;
  spend: number;
  revenue: number | null;
  revenueBasis: string;
  roas: number | null;
  ctr: number | null;
  cvr: number | null;
  conversions: number;
  impressions: number;
  frequency: number | null;
  /** Every action type Meta reported, by its own name. Null when not recorded. */
  actionCounts: Record<string, number> | null;
  breakevenRoas: number | null;
  marginPct: number | null;
  /** Freshness of the underlying Meta metrics, so stale data is visible. */
  dataAsOf: string | null;
  launchedAt: string | null;
  /** Launch to dataAsOf, paused time included. */
  daysSinceLaunch: number | null;
  adSets: InsightsAdSetSnapshot[];
  /**
   * Performance splits for this campaign. Empty when deep-sync has not yet
   * recorded any — which the analyst must report as "not collected" rather
   * than answering the question from campaign totals.
   */
  breakdowns: InsightsBreakdown[];
}

/** What the UI shows in the right-hand panel to prove the right target was read. */
export interface InsightsResolvedContext {
  resolvedBy: InsightsResolutionMethod;
  /** Human-readable explanation of how this campaign was chosen. */
  resolutionNote: string;
  campaign: InsightsCampaignSnapshot | null;
  coverage: {
    adSetsRead: number;
    adsRead: number;
  };
  /** Things the operator should know before trusting the answer. */
  caveats: string[];
  /** Other campaigns that also matched, so a wrong pick is obvious. */
  alternatives: Array<{ campaignId: string; name: string; status: string }>;
}

export interface InsightsAskResult {
  answer: string;
  context: InsightsResolvedContext;
  model: string | null;
  /** False when no campaign could be resolved — the UI asks the user to pick. */
  answered: boolean;
}

export interface InsightsComparison {
  verdict: string;
  winner: 'a' | 'b' | 'none';
  campaign: string;
  adSets: string;
  creatives: string;
  nextSteps: string[];
}

/** Counts only ad sets and ads that spent money: the rest have nothing to compare. */
export interface InsightsCompareCoverage {
  adSetsRead: number;
  adSetsTotal: number;
  adsRead: number;
  adsTotal: number;
}

export interface InsightsCompareResult {
  comparison: InsightsComparison;
  caveats: string[];
  coverage: { a: InsightsCompareCoverage; b: InsightsCompareCoverage };
}
