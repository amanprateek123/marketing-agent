/**
 * Run Performance Marketeer syncs from the command line, without starting the
 * HTTP server or any other module's jobs (no ScheduleModule, so no crons).
 *
 *   npx ts-node -r tsconfig-paths/register src/performance-marketeer/cli.ts <job> <from> <to> [product]
 *   node dist/performance-marketeer/cli.js <job> <from> <to> [product]     (in the container)
 *
 * job: all | visitor-days | orders | attribution | meta | runs | watch
 * `watch [preview|test|send] [campaignId]`: the hourly watcher's alerts (see the case below).
 * `bot`: run the Telegram bot in the foreground (local testing).
 * `ask <campaignId> [question]`: print the bot's answer without sending it.
 * `ideas <campaignId>`: the same for the Creative ideas button.
 * For `meta`, an optional 4th argument limits the parts: daily,entities,breakdowns,changes
 * (accounts can be limited with PM_META_ACCOUNT_IDS).
 */
import { Logger, Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { MongooseModule } from '@nestjs/mongoose';
import configuration from '../config/configuration';
import { PerformanceMarketeerModule } from './performance-marketeer.module';
import {
  PM_META_PARTS,
  PmMetaPart,
  PmSyncRequest,
  PmSyncService,
} from './sync/pm-sync.service';
import {
  IDEAS_BUTTON,
  PmWatcherService,
  WHY_BUTTON,
} from './watcher/pm-watcher.service';
import { PmTelegramClient, tgEscape } from './clients/pm-telegram.client';
import { PmBotService } from './bot/pm-bot.service';
import { costUsd } from './bot/bot.logic';
import { pmEnv, PmEnv } from './pm.config';

// The sync CLI must never pick up queued AI runs (the app's worker does that).
process.env.PM_AGENT_WORKER = 'false';
// Only the `bot` job polls Telegram (one poller per token).
process.env.PM_TELEGRAM_LISTEN = 'false';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, load: [configuration] }),
    MongooseModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        uri: config.get<string>('mongo.uri'),
      }),
    }),
    PerformanceMarketeerModule,
  ],
})
class PmCliModule {}

async function main() {
  const [job, from, to, extra] = process.argv.slice(2);
  // 4th argument: product for first-party jobs; for `meta`, comma-separated parts.
  const product = job === 'meta' ? undefined : extra;
  const app = await NestFactory.createApplicationContext(PmCliModule, {
    logger: ['log', 'warn', 'error'],
  });
  const sync = app.get(PmSyncService);
  const req: PmSyncRequest = { from, to, product, trigger: 'cli' };
  try {
    switch (job) {
      case 'all':
        await sync.all(req);
        break;
      case 'visitor-days':
        await sync.syncVisitorDays(req);
        break;
      case 'orders':
        await sync.syncOrders(req);
        break;
      case 'attribution':
        await sync.syncAttribution(req);
        break;
      case 'meta': {
        const parts = (
          extra ? extra.split(',') : [...PM_META_PARTS]
        ) as PmMetaPart[];
        const bad = parts.filter((p) => !PM_META_PARTS.includes(p));
        if (bad.length)
          throw new Error(`Unknown meta parts: ${bad.join(', ')}`);
        await sync.syncMeta(req, parts);
        break;
      }
      case 'watch': {
        // watch [preview|test|send] [campaignId]
        //   preview: print the messages and what each rule saw, send nothing
        //   test:    send one message with the alerts and the checks to Telegram, without logging
        //   send:    send and log, like the hourly job
        const mode = from || 'preview';
        if (!['preview', 'test', 'send'].includes(mode))
          throw new Error(
            'usage: cli.ts watch [preview|test|send] [campaignId]',
          );
        const watcher = app.get(PmWatcherService);
        const trace: string[] = [];
        const alerts = await watcher.run({
          send: mode === 'send',
          campaignId: to || undefined,
          trace,
        });
        console.log(`\nWhat each rule saw:\n${trace.join('\n')}\n`);
        const messages = watcher
          .byCampaign(alerts)
          .map((l) => watcher.message(l));
        for (const m of messages)
          console.log(`--- Telegram message ---\n${m}\n`);
        if (mode === 'test') {
          // One campaign's full check: its alerts (or "no alerts") plus what each rule saw. Not logged.
          const head =
            messages[0] ??
            `<b>${tgEscape(trace[0] ?? 'Campaign')}</b>\n\n✅ No alerts right now.`;
          await app.get(PmTelegramClient).send(
            `🧪 <b>Test check</b>\n\n${head}\n\n<b>What I checked</b>\n${tgEscape(
              trace
                .slice(1)
                .map((l) => `• ${l.trim()}`)
                .join('\n'),
            )}`,
            to
              ? {
                  buttons: [
                    WHY_BUTTON(to),
                    ...(alerts.some((a) => a.kind === 'fatigue')
                      ? [IDEAS_BUTTON(to)]
                      : []),
                  ],
                }
              : {},
          );
          console.log('Test message sent to Telegram (not logged).');
        }
        console.log(`${alerts.length} new alerts (${mode})`);
        break;
      }
      case 'ask':
      case 'ideas': {
        // ask <campaignId> [question] | ideas <campaignId>: print the bot's answer, send nothing
        const t0 = Date.now();
        const bot = app.get(PmBotService);
        const r = await (job === 'ideas'
          ? bot.ideas(from)
          : bot.draft(
              from,
              to ||
                'What is going wrong with this campaign and how do we fix it?',
            ));
        console.log(
          `\nChecks:\n${r.steps.map((s) => `${s.ok ? '✓' : '✗'} ${s.tool} ${JSON.stringify(s.args)} (${s.ms} ms)`).join('\n')}\n\n${r.text}\n`,
        );
        const price = app.get<PmEnv>(pmEnv.KEY).bot.price;
        console.log(
          `${Date.now() - t0} ms, usage ${JSON.stringify(r.usage)}, ~$${costUsd(r.usage, price).toFixed(5)}`,
        );
        break;
      }
      case 'bot':
        // Answers the team group until stopped (Ctrl-C). Don't run while the server listens.
        await app.get(PmBotService).listen();
        break;
      case 'runs':
        console.log(JSON.stringify(await sync.recentRuns(), null, 2));
        break;
      default:
        throw new Error(
          'usage: cli.ts <all|visitor-days|orders|attribution|meta|runs|watch|bot|ask|ideas> <from YYYY-MM-DD> <to YYYY-MM-DD> [product]',
        );
    }
  } finally {
    await app.close();
  }
}

main().catch((e) => {
  new Logger('pm-cli').error((e as Error).message);
  process.exit(1);
});
