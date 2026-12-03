import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { PmAnalysisService } from '../analysis/pm-analysis.service';
import {
  PmTelegramClient,
  tgEscape as esc,
} from '../clients/pm-telegram.client';
import { RULES } from '../analysis/pm-findings';
import { PmMetrics } from '../analysis/pm-analysis.types';
import { findPmProduct, IST_OFFSET_MS, pmEnv, PmEnv } from '../pm.config';
import { istDayFromToday } from '../pm.logic';
import { PmAlertDoc } from '../schemas/pm-alert.schema';
import { PmCampaignTarget } from '../schemas/pm-campaign-target.schema';
import { PmMetaDaily, PmMetaEntity } from '../schemas/pm-meta.schema';
import {
  belowGoal,
  cpaJump,
  fatigue,
  metaIssue,
  overMax,
  PmAlert,
  PmAlertKind,
  scale,
  spendPace,
  WATCH,
  Win,
} from './watcher.logic';

const ICON: Record<PmAlertKind, string> = {
  fatigue: '😴',
  cpa_jump: '📈',
  spend_fast: '🔥',
  spend_slow: '🐢',
  meta_issue: '⛔',
  scale: '🚀',
  below_goal: '🔻',
  over_max: '💸',
};
const inr = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;
/** Button under every alert; the bot (PmBotService) answers it. */
export const WHY_BUTTON = (campaignId: string) => ({
  text: '🤔 Why & how to fix',
  data: `why:${campaignId}`,
});
/** Second button, only under messages with a fatigue alert. */
export const IDEAS_BUTTON = (campaignId: string) => ({
  text: '🎨 Creative ideas',
  data: `ideas:${campaignId}`,
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Hourly watcher (D-45, B1): checks every active campaign with plain rules
 * (watcher.logic.ts) on the synced data and posts new alerts to the team's
 * Telegram group, one message per campaign. Makes no Meta calls; changes nothing.
 */
@Injectable()
export class PmWatcherService {
  private readonly logger = new Logger(PmWatcherService.name);

  constructor(
    private readonly analysis: PmAnalysisService,
    @InjectModel(PmMetaEntity.name)
    private readonly entities: Model<PmMetaEntity>,
    @InjectModel(PmMetaDaily.name)
    private readonly metaDaily: Model<PmMetaDaily>,
    @InjectModel(PmCampaignTarget.name)
    private readonly targets: Model<PmCampaignTarget>,
    @InjectModel(PmAlertDoc.name) private readonly alerts: Model<PmAlertDoc>,
    private readonly tg: PmTelegramClient,
    @Inject(pmEnv.KEY) private readonly env: PmEnv,
  ) {}

  /**
   * Check, then send what is new. CLI options: `send: false` only lists,
   * `campaignId` checks one
   * campaign, `trace` collects what each rule saw.
   */
  async run(
    opts: {
      send?: boolean;
      campaignId?: string;
      trace?: string[];
    } = {},
  ): Promise<PmAlert[]> {
    const fresh = await this.unsent(
      await this.collect(opts.campaignId, opts.trace),
    );
    if (opts.send === false || !fresh.length) return fresh;
    if (!this.tg.configured) {
      this.logger.warn(
        `${fresh.length} alerts not sent: PM_TELEGRAM_BOT_TOKEN / PM_TELEGRAM_CHAT_ID missing`,
      );
      return fresh;
    }
    const groups = this.byCampaign(fresh);
    let i = 0;
    for (const list of groups) {
      if (i++) await sleep(3100); // Telegram allows ~20 messages a minute in a group
      const messageId = await this.tg.send(this.message(list), {
        buttons: [
          WHY_BUTTON(list[0].campaignId),
          ...(list.some((a) => a.kind === 'fatigue')
            ? [IDEAS_BUTTON(list[0].campaignId)]
            : []),
        ],
      });
      const sentAt = new Date();
      await this.alerts.insertMany(
        list.map((a) => ({
          tenantId: this.env.tenantId,
          ...a,
          sentAt,
          telegramMessageId: messageId,
        })),
      );
    }
    this.logger.log(
      `Sent ${fresh.length} alerts for ${groups.length} campaigns`,
    );
    return fresh;
  }

  byCampaign(alerts: PmAlert[]): PmAlert[][] {
    const m = new Map<string, PmAlert[]>();
    for (const a of alerts)
      m.set(a.campaignId, [...(m.get(a.campaignId) ?? []), a]);
    return [...m.values()];
  }

  /** The Telegram message (HTML) for one campaign's alerts. */
  message(list: PmAlert[]) {
    return [
      `<b>${esc(list[0].campaignName)}</b>`,
      ...list.map((a) => `${ICON[a.kind]} ${esc(a.text)}`),
    ].join('\n\n');
  }

  /** Drops alerts already sent within their kind's resend window. */
  private async unsent(alerts: PmAlert[]) {
    if (!alerts.length) return alerts;
    const last = await this.alerts.aggregate<{ _id: string; at: Date }>([
      {
        $match: {
          tenantId: this.env.tenantId,
          key: { $in: alerts.map((a) => a.key) },
        },
      },
      { $group: { _id: '$key', at: { $max: '$sentAt' } } },
    ]);
    const sent = new Map(last.map((r) => [r._id, r.at.getTime()]));
    return alerts.filter((a) => {
      const at = sent.get(a.key);
      return (
        at == null || Date.now() - at > WATCH.resendHours[a.kind] * 3_600_000
      );
    });
  }

  /** Every rule over every campaign that is active and spent in the last 3 days. */
  async collect(campaignId?: string, trace?: string[]): Promise<PmAlert[]> {
    const tenantId = this.env.tenantId;
    const d = istDayFromToday;
    const today = d(0);
    const spent = await this.metaDaily.aggregate<{
      _id: string;
      today: number;
    }>([
      { $match: { tenantId, date: { $gte: d(-3) }, spend: { $gt: 0 } } },
      {
        $group: {
          _id: '$campaignId',
          today: { $sum: { $cond: [{ $eq: ['$date', today] }, '$spend', 0] } },
        },
      },
    ]);
    const spentToday = new Map(spent.map((s) => [s._id, s.today]));
    const camps = await this.entities
      .find({
        tenantId,
        level: 'campaign',
        effectiveStatus: 'ACTIVE',
        entityId: {
          $in: [...spentToday.keys()].filter(
            (id) => !campaignId || id === campaignId,
          ),
        },
      })
      .lean();
    if (!camps.length) {
      trace?.push('No active campaign that spent in the last 3 days matched.');
      return [];
    }
    const ids = camps.map((c) => c.entityId);
    const [saved, goals, tired] = await Promise.all([
      this.savedMeta(ids),
      this.targets.find({ tenantId, campaignId: { $in: ids } }).lean(),
      this.tiredAds(ids),
    ]);
    const goalOf = new Map(goals.map((g) => [g.campaignId, g]));
    const hour = new Date(Date.now() + IST_OFFSET_MS).getUTCHours();
    const last3 = { from: d(-3), to: d(-1) };
    const out: PmAlert[] = [];

    for (const camp of camps) {
      const c = { id: camp.entityId, name: camp.name };
      // Web products are judged on first-party orders, app/untracked ones on Meta (D-32, D-36).
      // ponytail: ignores D-38's per-campaign "orders don't link" fallback; add if web campaigns show 0 purchases here.
      const onMeta = !findPmProduct(camp.product);
      const win = (m: PmMetrics): Win =>
        onMeta
          ? {
              spend: m.spend,
              purchases: m.metaPurchases,
              revenue: m.metaPurchaseValue,
            }
          : {
              spend: m.spend,
              purchases: m.firstPartyOrders,
              revenue: m.firstPartyRevenue,
            };
      const [m3, m7] = await Promise.all([
        this.analysis.scopeMetrics(last3, 'campaign', c.id),
        this.analysis.scopeMetrics(
          { from: d(-10), to: d(-4) },
          'campaign',
          c.id,
        ),
      ]);
      const push = (a: PmAlert | null) => a && out.push(a);
      push(cpaJump(c, win(m3), win(m7)));
      const t = (line: string) => trace?.push(`  ${line}`);
      const cpa = (w: Win) =>
        w.purchases ? inr(w.spend / w.purchases) : 'no purchases';
      trace?.push(
        `${c.name} (${c.id}), judged on ${onMeta ? 'Meta' : 'first-party'} purchases`,
      );
      t(
        `Cost per purchase: last 3 days ${cpa(win(m3))} on ${win(m3).purchases}, 7 days before ${cpa(win(m7))} on ${win(m7).purchases}. Alerts at +${RULES.cpaRise * 100}% with ≥${RULES.cpaMinOrders} purchases in each.`,
      );

      const sets = saved.adsets.filter((s) => s.campaignId === c.id);
      const cbo = camp.budgetLevel === 'campaign';
      const budget = cbo
        ? camp.dailyBudget
        : sets.length
          ? sets.reduce((s, x) => s + (x.dailyBudget ?? 0), 0) || null
          : null;
      push(spendPace(c, spentToday.get(c.id) ?? 0, budget, hour));
      t(
        `Spend today: ${inr(spentToday.get(c.id) ?? 0)} by ${hour}:00, daily budget ${budget ? inr(budget) : 'unknown'} (${cbo ? 'campaign' : `${sets.length} ad sets`}). Fast: ≥${WATCH.fastShare * 100}% before ${WATCH.fastBeforeHour}:00. Slow: under ${WATCH.slowShare * 100}% of the expected pace from ${WATCH.slowFromHour}:00.`,
      );

      const goal = goalOf.get(c.id);
      const max = goal?.maxDailyBudget ?? null;
      const w3 = win(m3);
      push(
        belowGoal(
          c,
          w3,
          { purchases: m3.metaPurchases, revenue: m3.metaPurchaseValue },
          goal?.targetRoas ?? null,
          onMeta ? 'Meta' : 'first-party',
        ),
      );
      push(overMax(c, budget, max));
      t(
        !goal?.targetRoas
          ? 'Scale: no ROAS goal set, so not checked.'
          : `Scale: goal ROAS ${goal.targetRoas}, max ${max != null ? inr(max) : 'none'}/day. Last 3 days ROAS ${w3.spend ? (w3.revenue / w3.spend).toFixed(2) : '–'} on ${w3.purchases} purchases, ${inr(w3.spend / 3)}/day.${max != null && budget != null && budget >= max ? ' Budget already at or above the max, so no scale alert.' : ''}`,
      );
      if (
        goal?.targetRoas &&
        !(max != null && budget != null && budget >= max)
      ) {
        if (cbo)
          push(
            scale(
              c,
              { ...c, level: 'campaign' },
              win(m3),
              budget,
              goal.targetRoas,
              max,
            ),
          );
        else
          for (const s of sets)
            push(
              scale(
                c,
                { id: s.id, name: s.name, level: 'adset' },
                win(await this.analysis.scopeMetrics(last3, 'adset', s.id)),
                s.dailyBudget,
                goal.targetRoas,
                max,
              ),
            );
      }
      for (const ad of saved.flagged.filter((a) => a.campaignId === c.id))
        out.push(metaIssue(c, ad));
      for (const ad of tired.get(c.id) ?? []) out.push(fatigue(c, ad));
      t(
        `Meta flagged/rejected ads: ${saved.flagged.filter((a) => a.campaignId === c.id).length}. Tired running ads: ${(tired.get(c.id) ?? []).length}.`,
      );
    }
    return out;
  }

  /** Fatigued ads (fatigueOf over 30 days) that are still running, by campaign. */
  private async tiredAds(campaignIds: string[]) {
    const { rows } = await this.analysis.fatigue({
      from: istDayFromToday(-30),
      to: istDayFromToday(-1),
    });
    const fatigued = rows.filter((r) => r.status === 'fatigued');
    const ads = await this.entities
      .find({
        tenantId: this.env.tenantId,
        level: 'ad',
        effectiveStatus: 'ACTIVE',
        campaignId: { $in: campaignIds },
        entityId: { $in: fatigued.map((r) => r.adId) },
      })
      .lean();
    const campOf = new Map(ads.map((a) => [a.entityId, a.campaignId]));
    const out = new Map<
      string,
      ((typeof fatigued)[number] & { id: string; name: string })[]
    >();
    for (const r of fatigued) {
      const cid = campOf.get(r.adId);
      if (cid)
        out.set(cid, [
          ...(out.get(cid) ?? []),
          { ...r, id: r.adId, name: r.adName },
        ]);
    }
    return out;
  }

  /**
   * Ad set budgets and ads Meta stopped or flagged, from the synced copy (no
   * Meta calls: the sync's token is often at its request limit). Ad sets and
   * ads are refreshed nightly, so these can be up to a day old; campaign
   * budgets are refreshed hourly.
   * ponytail: live checks can come back after Meta Standard Access (D-16).
   */
  private async savedMeta(campaignIds: string[]) {
    const [sets, ads] = await Promise.all([
      this.entities
        .find({
          tenantId: this.env.tenantId,
          level: 'adset',
          effectiveStatus: 'ACTIVE',
          campaignId: { $in: campaignIds },
        })
        .lean(),
      this.entities
        .find({
          tenantId: this.env.tenantId,
          level: 'ad',
          effectiveStatus: { $in: ['WITH_ISSUES', 'DISAPPROVED'] },
          campaignId: { $in: campaignIds },
        })
        .lean(),
    ]);
    return {
      adsets: sets.map((s) => ({
        id: s.entityId,
        name: s.name,
        campaignId: s.campaignId,
        dailyBudget: s.dailyBudget,
      })),
      flagged: ads.map((a) => ({
        id: a.entityId,
        name: a.name,
        campaignId: a.campaignId,
        status: a.effectiveStatus.toLowerCase().replace(/_/g, ' '),
        issue: '',
      })),
    };
  }
}
