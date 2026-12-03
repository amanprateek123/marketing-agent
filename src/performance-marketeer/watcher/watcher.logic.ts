/**
 * The hourly watcher's rules (D-45, step B1). Plain code, no model: each rule
 * turns numbers into an alert or nothing. No I/O here; watcher.logic.spec.ts
 * has one check per rule.
 */
import { RULES } from '../analysis/pm-findings';
import { poissonRateZ } from '../analysis/pm-stats';

export type PmAlertKind =
  | 'fatigue'
  | 'cpa_jump'
  | 'spend_fast'
  | 'spend_slow'
  | 'meta_issue'
  | 'scale'
  | 'below_goal'
  | 'over_max';

export interface PmAlert {
  /** One alert per key per day (pm_alerts dedupe). */
  key: string;
  kind: PmAlertKind;
  campaignId: string;
  campaignName: string;
  /** One line, plain text (escaped when sent). */
  text: string;
  facts: Record<string, number | string | null>;
}

/** Thresholds to tune after a week of real alerts. */
export const WATCH = {
  /** Spend-fast: this share of the daily budget gone before `fastBeforeHour`. */
  fastShare: 0.9,
  fastBeforeHour: 18,
  /** Spend-slow: from this IST hour, under this share of the expected pace. */
  slowFromHour: 14,
  slowShare: 0.5,
  /** Scale: purchases in the last 3 days, and spend vs budget that shows the budget is the limit. */
  scaleMinPurchases: 5,
  scaleBudgetUse: 0.9,
  /** Below goal: 3-day ROAS under this share of the goal, after at least this much spend. */
  belowGoalShare: 0.7,
  belowGoalMinSpend: 3000,
  /** Hours before the same alert is sent again (an ad stays rejected or tired until someone acts). */
  resendHours: {
    fatigue: 72,
    cpa_jump: 24,
    spend_fast: 24,
    spend_slow: 24,
    meta_issue: Infinity,
    scale: 24,
    below_goal: 24,
    over_max: 24,
  } as Record<PmAlertKind, number>,
};

export interface Camp {
  id: string;
  name: string;
}
/** Purchases and revenue of one window, from whichever source the campaign is judged on. */
export interface Win {
  spend: number;
  purchases: number;
  revenue: number;
}

const inr = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;
const pct = (n: number) => `${n > 0 ? '+' : ''}${Math.round(n * 100)}%`;
const r2 = (n: number | null) => (n == null ? null : Math.round(n * 100) / 100);

/** Cost per purchase, last 3 days vs the 7 before: RULES.cpaRise, enough purchases, and a real change (z-test). */
export function cpaJump(c: Camp, now: Win, before: Win): PmAlert | null {
  if (Math.min(now.purchases, before.purchases) < RULES.cpaMinOrders)
    return null;
  const cpa1 = now.spend / now.purchases;
  const cpa0 = before.spend / before.purchases;
  const rise = cpa1 / cpa0 - 1;
  const z = poissonRateZ(
    now.purchases,
    now.spend,
    before.purchases,
    before.spend,
  );
  if (rise < RULES.cpaRise || z == null || z > -RULES.zCritical) return null;
  return {
    key: `cpa_jump:${c.id}`,
    kind: 'cpa_jump',
    campaignId: c.id,
    campaignName: c.name,
    text: `Cost per purchase ${inr(cpa0)} → ${inr(cpa1)} (${pct(rise)}): ${now.purchases} purchases in the last 3 days vs ${before.purchases} in the 7 before.`,
    facts: {
      cpa0: r2(cpa0),
      cpa1: r2(cpa1),
      purchases3d: now.purchases,
      purchases7d: before.purchases,
    },
  };
}

/** Today's spend against the daily budget, by IST hour (0–23). */
export function spendPace(
  c: Camp,
  spentToday: number,
  dailyBudget: number | null,
  hour: number,
): PmAlert | null {
  if (!dailyBudget) return null;
  const base = { campaignId: c.id, campaignName: c.name };
  const facts = { spentToday: Math.round(spentToday), dailyBudget, hour };
  if (
    hour < WATCH.fastBeforeHour &&
    spentToday >= WATCH.fastShare * dailyBudget
  )
    return {
      ...base,
      key: `spend_fast:${c.id}`,
      kind: 'spend_fast',
      text: `Spent ${inr(spentToday)} by ${hour}:00, ${Math.round((spentToday / dailyBudget) * 100)}% of the ${inr(dailyBudget)} daily budget. Nothing left for the evening.`,
      facts,
    };
  const expected = (dailyBudget * hour) / 24;
  if (hour >= WATCH.slowFromHour && spentToday < WATCH.slowShare * expected)
    return {
      ...base,
      key: `spend_slow:${c.id}`,
      kind: 'spend_slow',
      text: `Spent only ${inr(spentToday)} by ${hour}:00 (about ${inr(expected)} expected on a ${inr(dailyBudget)} budget). Delivery is stuck or the audience is too small.`,
      facts,
    };
  return null;
}

/** An ad Meta has stopped or flagged. */
export function metaIssue(
  c: Camp,
  ad: { id: string; name: string; status: string; issue: string },
): PmAlert {
  return {
    key: `meta_issue:${ad.id}`,
    kind: 'meta_issue',
    campaignId: c.id,
    campaignName: c.name,
    text: `Ad "${ad.name}" is ${ad.status}${ad.issue ? `: ${ad.issue}` : ''}.`,
    facts: { adId: ad.id, status: ad.status },
  };
}

/** Fatigue verdict from fatigueOf() (first 7 vs last 7 active days). */
export function fatigue(
  c: Camp,
  ad: {
    id: string;
    name: string;
    frequencyFirst7: number | null;
    frequencyLast7: number | null;
    ctrFirst7: number | null;
    ctrLast7: number | null;
  },
): PmAlert {
  const f = (n: number | null) => (n == null ? '?' : n.toFixed(1));
  const p = (n: number | null) =>
    n == null ? '?' : `${(n * 100).toFixed(1)}%`;
  return {
    key: `fatigue:${ad.id}`,
    kind: 'fatigue',
    campaignId: c.id,
    campaignName: c.name,
    text: `Ad "${ad.name}" is tired: each person sees it ${f(ad.frequencyFirst7)} → ${f(ad.frequencyLast7)} times a day, click rate ${p(ad.ctrFirst7)} → ${p(ad.ctrLast7)} (first 7 vs last 7 days). Needs a new creative.`,
    facts: {
      adId: ad.id,
      freq0: r2(ad.frequencyFirst7),
      freq1: r2(ad.frequencyLast7),
      ctr0: ad.ctrFirst7,
      ctr1: ad.ctrLast7,
    },
  };
}

/**
 * Room to scale: last 3 days at or above the goal's ROAS on enough purchases,
 * spending nearly the whole budget (so the budget is the limit), and under the
 * owner's max daily budget. Needs a ROAS goal: without one there is no bar.
 */
export function scale(
  c: Camp,
  owner: { id: string; name: string; level: 'campaign' | 'adset' },
  last3: Win,
  dailyBudget: number | null,
  targetRoas: number | null,
  maxDailyBudget: number | null,
): PmAlert | null {
  if (!targetRoas || !dailyBudget || last3.purchases < WATCH.scaleMinPurchases)
    return null;
  const roas = last3.revenue / last3.spend;
  if (roas < targetRoas) return null;
  if (last3.spend / 3 < WATCH.scaleBudgetUse * dailyBudget) return null;
  if (maxDailyBudget != null && dailyBudget >= maxDailyBudget) return null;
  const what = owner.level === 'adset' ? `Ad set "${owner.name}"` : 'Campaign';
  const room = maxDailyBudget != null ? `, max ${inr(maxDailyBudget)}` : '';
  return {
    key: `scale:${owner.id}`,
    kind: 'scale',
    campaignId: c.id,
    campaignName: c.name,
    text: `${what} can take more budget: ROAS ${roas.toFixed(2)} vs goal ${targetRoas} over 3 days on ${last3.purchases} purchases, spending its full ${inr(dailyBudget)}/day budget${room}.`,
    facts: {
      ownerId: owner.id,
      roas: r2(roas),
      targetRoas,
      purchases3d: last3.purchases,
      dailyBudget,
      maxDailyBudget,
    },
  };
}

/**
 * Last 3 days well under the goal's ROAS after real spend. Shows Meta's
 * numbers next to ours: when they disagree a lot, the cause may be tracking.
 */
export function belowGoal(
  c: Camp,
  last3: Win,
  meta: { purchases: number; revenue: number },
  targetRoas: number | null,
  judgedOn: 'first-party' | 'Meta',
): PmAlert | null {
  if (!targetRoas || last3.spend < WATCH.belowGoalMinSpend) return null;
  const roas = last3.revenue / last3.spend;
  if (roas >= WATCH.belowGoalShare * targetRoas) return null;
  const metaRoas = meta.revenue / last3.spend;
  const other =
    judgedOn === 'first-party'
      ? ` Meta reports ROAS ${metaRoas.toFixed(2)} on ${meta.purchases} purchases.`
      : '';
  return {
    key: `below_goal:${c.id}`,
    kind: 'below_goal',
    campaignId: c.id,
    campaignName: c.name,
    text: `Far below goal: ROAS ${roas.toFixed(2)} vs goal ${targetRoas} in the last 3 days (${inr(last3.spend)} spent, ${last3.purchases} purchases, ${judgedOn} numbers).${other}`,
    facts: {
      roas: r2(roas),
      targetRoas,
      spend3d: Math.round(last3.spend),
      purchases3d: last3.purchases,
      metaRoas: r2(metaRoas),
      metaPurchases3d: meta.purchases,
    },
  };
}

/** Daily budget set above the owner's max for the campaign. */
export function overMax(
  c: Camp,
  dailyBudget: number | null,
  maxDailyBudget: number | null,
): PmAlert | null {
  if (
    dailyBudget == null ||
    maxDailyBudget == null ||
    dailyBudget <= maxDailyBudget
  )
    return null;
  return {
    key: `over_max:${c.id}`,
    kind: 'over_max',
    campaignId: c.id,
    campaignName: c.name,
    text: `Daily budget is ${inr(dailyBudget)}, above your max of ${inr(maxDailyBudget)} for this campaign.`,
    facts: { dailyBudget, maxDailyBudget },
  };
}
