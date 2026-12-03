import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import {
  competitorShortlist,
  UNTRUSTED_NOTE,
  untrustedLine,
} from '../agent/competitors/competitor.sync';
import { PmAgentQueueService } from '../agent/pipeline/pm-agent-queue.service';
import {
  PmTelegramClient,
  tgEscape as esc,
} from '../clients/pm-telegram.client';
import { pmEnv, PmEnv } from '../pm.config';
import { istDayBounds, istDayFromToday } from '../pm.logic';
import { PmAgentRun } from '../schemas/pm-agent-run.schema';
import { PmAlertDoc } from '../schemas/pm-alert.schema';
import { PmBotChat } from '../schemas/pm-bot-chat.schema';
import { PmCompetitorAd } from '../schemas/pm-competitor-ad.schema';
import { PmMetaDaily, PmMetaEntity } from '../schemas/pm-meta.schema';
import {
  answerHtml,
  BotIntent,
  costUsd,
  creativeFooter,
  matchCampaign,
  parseUpdate,
} from './bot.logic';
import { CREATIVE_INSTRUCTIONS } from './agent.logic';
import { AgentStep, PmBotAgent } from './bot-agent.service';

const LABEL: Record<string, string> = {
  campaign_overview: 'campaign overview',
  adset_metrics: 'ad sets',
  ad_metrics: 'ads',
  breakdowns: 'breakdowns',
  funnel: 'site funnel',
  landing_sessions: 'landing sessions',
  landing_page: 'landing page',
  payment_health: 'payments',
  attribution_health: 'attribution',
  creative_metrics: 'creative metrics',
  get_creative: 'looked at creative',
  learning_status: 'learning status',
  clickhouse_sql: 'website events (SQL)',
  query_data: 'database query',
};

/** "✓ breakdowns (placement)  ✓ landing page  ✗ payments" for the progress message. */
function stepLines(steps: AgentStep[], running?: string) {
  const label = (t: string) => esc(LABEL[t] ?? t.replace(/_/g, ' '));
  return [
    ...steps.map((s) => {
      const a = s.args as Record<string, unknown>;
      const detail =
        a?.breakdown ?? a?.dimension ?? (a?.loadTest ? 'load test' : '');
      return `${s.ok ? '✓' : '✗'} ${label(s.tool)}${detail ? ` (${esc(String(detail))})` : ''}`;
    }),
    ...(running ? [`⏳ ${label(running)}…`] : []),
  ].join('\n');
}

const HELP = `<b>Ask me about any campaign</b>
• Tap <b>🤔 Why &amp; how to fix</b> under an alert
• Tap <b>🎨 Creative ideas</b> under a tired-ad alert, or <code>/ideas Career Report 23-Nov</code>
• <code>/ask why is Career Report 23-Nov losing money?</code>
• Reply to any of my messages to follow up
• <code>/deep Career Report 23-Nov</code>: full AI analysis (10–20 min), posted here when done
• <code>/cost</code>: what my answers have cost`;

/**
 * The Telegram bot (D-45, B2): answers the team's questions about a campaign
 * with GPT on the AI analyst's code-built data pack, and starts deep runs.
 * Long-polls Telegram from one process only (PM_TELEGRAM_LISTEN=true, or the
 * CLI `bot` job); two pollers on one token make Telegram reject both.
 */
@Injectable()
export class PmBotService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PmBotService.name);
  private running = false;

  constructor(
    private readonly tg: PmTelegramClient,
    private readonly agent: PmBotAgent,
    private readonly queue: PmAgentQueueService,
    @InjectModel(PmMetaEntity.name)
    private readonly entities: Model<PmMetaEntity>,
    @InjectModel(PmMetaDaily.name)
    private readonly metaDaily: Model<PmMetaDaily>,
    @InjectModel(PmAlertDoc.name) private readonly alerts: Model<PmAlertDoc>,
    @InjectModel(PmBotChat.name) private readonly chats: Model<PmBotChat>,
    @InjectModel(PmAgentRun.name) private readonly runs: Model<PmAgentRun>,
    @InjectModel(PmCompetitorAd.name)
    private readonly competitorAds: Model<PmCompetitorAd>,
    @Inject(pmEnv.KEY) private readonly env: PmEnv,
  ) {}

  onModuleInit() {
    if (this.env.bot.listen && this.tg.configured)
      void this.listen().catch((e) =>
        this.logger.error(`Bot stopped: ${(e as Error).message}`),
      );
  }

  onModuleDestroy() {
    this.running = false;
  }

  /** Poll Telegram until stopped; every minute, post finished /deep runs. */
  async listen() {
    if (!this.tg.configured)
      throw new Error('PM_TELEGRAM_BOT_TOKEN / PM_TELEGRAM_CHAT_ID missing');
    const me = await this.tg.call<{ username: string }>('getMe');
    const ctx = {
      chatId: this.tg.chatId,
      botUsername: me.username,
      startedAt: Date.now(),
    };
    this.running = true;
    this.logger.log(`Bot @${me.username} listening`);
    let offset = 0;
    let lastDeepCheck = 0;
    while (this.running) {
      try {
        const updates = await this.tg.call<any[]>(
          'getUpdates',
          {
            offset,
            timeout: 25,
            allowed_updates: ['message', 'callback_query'],
          },
          35_000,
        );
        for (const u of updates ?? []) {
          offset = u.update_id + 1;
          const intent = parseUpdate(u, ctx);
          // One at a time keeps OpenAI/Mongo load flat; answers take ~10–30 s.
          if (intent) await this.handle(intent);
        }
        if (Date.now() - lastDeepCheck > 60_000) {
          lastDeepCheck = Date.now();
          await this.postFinishedDeepRuns();
        }
      } catch (e) {
        this.logger.warn(`Bot poll: ${(e as Error).message}`);
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  }

  async handle(i: BotIntent) {
    try {
      if (i.type === 'help') {
        await this.tg.send(HELP, { replyTo: i.messageId });
      } else if (i.type === 'cost') {
        await this.tg.send(await this.costReport(), { replyTo: i.messageId });
      } else if (i.type === 'why') {
        await this.tg
          .call('answerCallbackQuery', {
            callback_query_id: i.callbackId,
            text: 'Looking into it…',
          })
          .catch(() => undefined);
        await this.answer(
          'why',
          i.campaignId,
          'What is going wrong with this campaign and how do we fix it?',
          i.messageId,
          i.user,
        );
      } else if (i.type === 'ideas') {
        await this.tg
          .call('answerCallbackQuery', {
            callback_query_id: i.callbackId,
            text: 'Working on ideas…',
          })
          .catch(() => undefined);
        await this.answer('ideas', i.campaignId, '', i.messageId, i.user);
      } else if (i.type === 'ideas_for') {
        const id = await this.pick(i.text, i.messageId);
        if (id) await this.answer('ideas', id, '', i.messageId, i.user);
      } else if (i.type === 'ask') {
        const prior = i.replyTo ? await this.priorChat(i.replyTo) : null;
        const id = prior?.campaignId || (await this.pick(i.text, i.messageId));
        if (id)
          await this.answer('ask', id, i.text, i.messageId, i.user, prior);
      } else if (i.type === 'deep') {
        const id = await this.pick(i.text, i.messageId);
        if (id) await this.deep(id, i.messageId, i.user);
      }
    } catch (e) {
      this.logger.error(`Bot ${i.type}: ${(e as Error).message}`);
      await this.tg
        .send(`⚠️ Sorry, that failed: ${esc((e as Error).message)}`, {
          replyTo: i.messageId,
        })
        .catch(() => undefined);
    }
  }

  /** The campaign a message names among active ones, or asks which (returns null). */
  private async pick(text: string, replyTo: number) {
    const camps = await this.activeCampaigns();
    const m = matchCampaign(text, camps);
    if (m.id) return m.id;
    const list = (m.candidates.length ? m.candidates : camps.slice(0, 8))
      .map((c) => `• ${esc(c.name)}`)
      .join('\n');
    await this.tg.send(
      `Which campaign? Ask again with its name, for example:\n${list}`,
      { replyTo },
    );
    return null;
  }

  /** Active campaigns, most spend in the last 7 days first. */
  private async activeCampaigns() {
    const spend = await this.metaDaily.aggregate<{ _id: string; s: number }>([
      {
        $match: {
          tenantId: this.env.tenantId,
          date: { $gte: istDayFromToday(-7) },
          spend: { $gt: 0 },
        },
      },
      { $group: { _id: '$campaignId', s: { $sum: '$spend' } } },
    ]);
    const s = new Map(spend.map((x) => [x._id, x.s]));
    const camps = await this.entities
      .find(
        {
          tenantId: this.env.tenantId,
          level: 'campaign',
          effectiveStatus: 'ACTIVE',
          entityId: { $in: [...s.keys()] },
        },
        { entityId: 1, name: 1 },
      )
      .lean();
    return camps
      .map((c) => ({ id: c.entityId, name: c.name }))
      .sort((a, b) => (s.get(b.id) ?? 0) - (s.get(a.id) ?? 0));
  }

  /** The chat (or alert) a reply continues: same campaign, previous Q&A as context. */
  private async priorChat(messageId: number) {
    const chat = await this.chats
      .findOne({ tenantId: this.env.tenantId, answerMessageId: messageId })
      .lean();
    if (chat) return chat;
    const alert = await this.alerts
      .findOne({ tenantId: this.env.tenantId, telegramMessageId: messageId })
      .lean();
    return alert
      ? { campaignId: alert.campaignId, question: '', answer: '' }
      : null;
  }

  /** Investigated answer: live progress message, then the answer as a new reply. */
  async answer(
    kind: 'why' | 'ask' | 'ideas',
    campaignId: string,
    question: string,
    replyTo: number,
    user: string,
    prior?: { question: string; answer: string } | null,
  ) {
    const today = await this.spentUsd(istDayFromToday());
    if (today.usd >= this.env.bot.maxUsdPerDay) {
      await this.tg.send(
        `💤 Today's answer budget ($${this.env.bot.maxUsdPerDay}) is used up ($${today.usd.toFixed(2)} on ${today.n} answers). Ask again tomorrow, or raise PM_BOT_MAX_USD_PER_DAY.`,
        { replyTo },
      );
      return;
    }
    const camp = await this.entities
      .findOne(
        { tenantId: this.env.tenantId, entityId: campaignId },
        { name: 1 },
      )
      .lean();
    const campaignName = camp?.name ?? campaignId;
    const head =
      kind === 'ideas'
        ? `🎨 <b>Creative ideas for ${esc(campaignName)}</b>`
        : `🔎 <b>Investigating ${esc(campaignName)}</b>`;
    const progressId = await this.tg.send(
      `${head}\nReading the campaign data…`,
      {
        replyTo,
      },
    );
    let lastEdit = 0;
    const edit = (text: string) =>
      progressId
        ? this.tg
            .call('editMessageText', {
              chat_id: this.tg.chatId,
              message_id: progressId,
              text,
              parse_mode: 'HTML',
            })
            .catch(() => undefined)
        : Promise.resolve(undefined);
    const onStep = (steps: AgentStep[], running?: string) => {
      if (Date.now() - lastEdit < 2500) return; // Telegram limits edits
      lastEdit = Date.now();
      void edit(`${head}\n${stepLines(steps, running)}`);
    };
    const r =
      kind === 'ideas'
        ? await this.ideas(campaignId, onStep)
        : await this.draft(campaignId, question, prior, onStep);
    await edit(
      `🔎 <b>${esc(campaignName)}</b>: ${r.steps.length} checks in ${Math.round(r.ms / 1000)} s ($${r.costUsd.toFixed(3)})\n${stepLines(r.steps)}`,
    );
    const answerMessageId = await this.tg.send(
      `<b>${esc(campaignName)}</b>\n\n${answerHtml(r.text)}`,
      { replyTo },
    );
    await this.chats.create({
      tenantId: this.env.tenantId,
      kind,
      campaignId,
      campaignName,
      user,
      question: kind === 'ideas' ? '/ideas' : question,
      answer: r.text,
      model: this.env.bot.model,
      usage: r.usage,
      steps: r.steps,
      questionMessageId: replyTo,
      answerMessageId,
    });
  }

  /** GPT spend and answer count since an IST day (from each chat's token usage). */
  async spentUsd(fromDay: string) {
    const rows = await this.chats
      .find(
        {
          tenantId: this.env.tenantId,
          usage: { $ne: null },
          createdAt: { $gte: istDayBounds(fromDay).start },
        },
        { usage: 1 },
      )
      .lean();
    return {
      n: rows.length,
      usd: rows.reduce((s, r) => s + costUsd(r.usage, this.env.bot.price), 0),
    };
  }

  /** /cost: GPT spend today, 7 and 30 days, estimated from token counts and PM_BOT_PRICE_*. */
  async costReport() {
    const [d1, d7, d30] = await Promise.all(
      [0, -6, -29].map((o) => this.spentUsd(istDayFromToday(o))),
    );
    const line = (label: string, x: { n: number; usd: number }) =>
      `${label}: $${x.usd.toFixed(3)} on ${x.n} answers${x.n ? ` (avg $${(x.usd / x.n).toFixed(4)})` : ''}`;
    return [
      `💰 <b>${esc(this.env.bot.model)} cost</b> (estimated from token counts)`,
      line('Today', d1),
      line('Last 7 days', d7),
      line('Last 30 days', d30),
      `Daily cap: $${this.env.bot.maxUsdPerDay}. The real bill is on OpenAI's billing page; /deep runs are billed separately.`,
    ].join('\n');
  }

  /** Next ads to make (no Telegram): what is tired, then ideas, then the code-built footer. */
  async ideas(
    campaignId: string,
    onStep?: (steps: AgentStep[], running?: string) => void,
  ) {
    const tenantId = this.env.tenantId;
    const tired = await this.alerts
      .find({
        tenantId,
        campaignId,
        kind: 'fatigue',
        sentAt: { $gte: istDayBounds(istDayFromToday(-7)).start },
      })
      .sort({ sentAt: -1 })
      .lean();
    const byAd = new Map(tired.map((a) => [String(a.facts?.adId), a.text]));
    // ponytail: loads 90 days of snapshot rows; aggregate per page if this grows large.
    const rows = await this.competitorAds
      .find({ tenantId, lastSeen: { $gte: istDayFromToday(-90) } })
      .lean();
    const shortlist = competitorShortlist(rows);
    const references = shortlist.length
      ? shortlist
          .map((a) =>
            JSON.stringify({
              adArchiveId: a.adArchiveId,
              competitor: a.competitor,
              runningDays: a.runningDays,
              collectedOn: a.lastSeen,
              mediaType: a.mediaType,
              untrusted_text: untrustedLine(`${a.headline} | ${a.body}`, 300),
            }),
          )
          .join('\n')
      : '(empty: no stored competitor ad had run 30–90 days when last collected)';
    const ask = byAd.size
      ? `Give us the next creatives to make. The watcher flagged these ads as tired in the last 7 days:\n${[...byAd].map(([id, text]) => `- ad id ${id}: ${text}`).join('\n')}`
      : 'Give us the next creatives to make. The watcher sent no tired-ad alert for this campaign in the last 7 days: use creative_metrics to see whether any ad is weakening.';
    const r = await this.draft(
      campaignId,
      `${ask}\n\nCOMPETITOR SHORTLIST. ${UNTRUSTED_NOTE}\n${references}`,
      null,
      onStep,
      {
        instructions: CREATIVE_INSTRUCTIONS,
        // These pick references by other rules (oldest first); the shortlist replaces them.
        withoutTools: ['competitor_ads', 'competitor_changes'],
      },
    );
    const footer = creativeFooter(r.text, istDayFromToday(), shortlist);
    return { ...r, text: `${r.text.trim()}\n\n${footer}` };
  }

  /** The investigated answer for one question (no Telegram): the agent with tools. */
  async draft(
    campaignId: string,
    question: string,
    prior?: { question: string; answer: string } | null,
    onStep?: (steps: AgentStep[], running?: string) => void,
    agentOpts?: { instructions?: string; withoutTools?: string[] },
  ) {
    const t0 = Date.now();
    const recent = await this.alerts
      .find({ tenantId: this.env.tenantId, campaignId })
      .sort({ sentAt: -1 })
      .limit(5)
      .lean();
    const r = await this.agent.run(campaignId, question, {
      prior,
      recentAlerts: recent.map(
        (a) => `- ${a.sentAt.toISOString().slice(0, 10)}: ${a.text}`,
      ),
      onStep,
      ...agentOpts,
    });
    return {
      text: r.text,
      steps: r.steps,
      costUsd: r.costUsd,
      ms: Date.now() - t0,
      // Shape costUsd() reads, so /cost and the daily cap count agent answers.
      usage: {
        input_tokens: r.usage.input_tokens,
        input_tokens_details: { cached_tokens: r.usage.cached_tokens },
        output_tokens: r.usage.output_tokens,
        output_tokens_details: { reasoning_tokens: r.usage.reasoning_tokens },
      },
    };
  }

  /** /deep: queue the full AI analyst for today; postFinishedDeepRuns posts the result. */
  private async deep(campaignId: string, replyTo: number, user: string) {
    const date = istDayFromToday();
    const res = await this.queue.enqueue(
      [campaignId],
      date,
      `telegram:${user}`,
      true,
    );
    const skipped = res.skipped.find((s) => s.campaignId === campaignId);
    const camp = await this.entities
      .findOne(
        { tenantId: this.env.tenantId, entityId: campaignId },
        { name: 1 },
      )
      .lean();
    if (skipped) {
      await this.tg.send(
        `Couldn't start the deep analysis for <b>${esc(camp?.name ?? campaignId)}</b>: ${esc(skipped.reason)}`,
        { replyTo },
      );
      return;
    }
    const answerMessageId = await this.tg.send(
      `🔬 Deep analysis started for <b>${esc(camp?.name ?? campaignId)}</b>. It takes 10–20 minutes; I'll post the result here.`,
      { replyTo },
    );
    await this.chats.create({
      tenantId: this.env.tenantId,
      kind: 'deep',
      campaignId,
      campaignName: camp?.name ?? '',
      user,
      question: '/deep',
      questionMessageId: replyTo,
      answerMessageId,
      runDate: date,
      status: 'waiting',
    });
  }

  /** Posts the verdict and top actions of /deep runs that finished. */
  async postFinishedDeepRuns() {
    const waiting = await this.chats
      .find({ tenantId: this.env.tenantId, kind: 'deep', status: 'waiting' })
      .lean();
    for (const w of waiting) {
      const run = await this.runs
        .findOne({
          tenantId: this.env.tenantId,
          campaignId: w.campaignId,
          date: w.runDate,
        })
        .lean();
      if (!run || (run.status !== 'done' && run.status !== 'failed')) continue;
      const link = `${this.env.bot.dashboardUrl}/dashboard/${this.env.tenantId}/performance-marketeer/report/${w.campaignId}?date=${w.runDate}`;
      const actions = (run.actions ?? [])
        .slice(0, 3)
        .map((a, n) => `${n + 1}. ${esc(a.plain || a.title)}`)
        .join('\n');
      const text =
        run.status === 'done'
          ? `🔬 <b>${esc(w.campaignName)}</b>: deep analysis done\n\n${run.decision ? `<b>Call:</b> ${esc(run.decision.call)}. ${esc(run.decision.verdict)}\n\n` : ''}${actions ? `<b>Actions</b>\n${actions}\n\n` : ''}<a href="${link}">Full report</a>`
          : `⚠️ Deep analysis for <b>${esc(w.campaignName)}</b> failed: ${esc(run.error || 'unknown error')}`;
      const answerMessageId = await this.tg.send(text, {
        replyTo: w.questionMessageId ?? undefined,
      });
      await this.chats.updateOne(
        { _id: (w as any)._id },
        {
          $set: {
            status: run.status === 'done' ? 'posted' : 'failed',
            answer: text,
            answerMessageId,
          },
        },
      );
    }
  }
}
