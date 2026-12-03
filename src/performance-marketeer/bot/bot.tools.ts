import { Inject, Injectable } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { z } from 'zod';
import { PmToolDef } from '../agent/tools/pm-tool';
import { PmClickhouseClient } from '../clients/pm-clickhouse.client';
import { pmEnv, PmEnv } from '../pm.config';
import { checkClickhouseSql, checkPipeline, QUERYABLE } from './agent.logic';

const MAX_ROWS = 200;

/**
 * The bot agent's raw query tools, for questions the named tools don't cover.
 * Both are read-only and guarded (agent.logic.ts): ClickHouse on website
 * events only, Mongo on our synced pm_* copies (no names, phones or emails).
 */
@Injectable()
export class PmBotTools {
  constructor(
    private readonly clickhouse: PmClickhouseClient,
    @InjectConnection() private readonly conn: Connection,
    @Inject(pmEnv.KEY) private readonly env: PmEnv,
  ) {}

  defs(): PmToolDef[] {
    return [
      {
        name: 'clickhouse_sql',
        description: `Read-only SQL on OpenPanel website events (ClickHouse table openpanel.events). Only for what funnel / landing_sessions / payment_health don't answer. Rules: one SELECT; WHERE project_id = '${this.clickhouse.project}' AND a created_at window of 14 days or less; name columns (no *); no ip/latitude/longitude/profiles; read single map keys like properties['percent']. Columns: name (event), device_id, profile_id, session_id, path, origin, referrer, referrer_name, referrer_type, created_at, country, region (Indian state), city, os, browser, device, brand, model, sdk_name, properties (Map(String,String); URL params as properties['__query.utm_content'] etc.; scroll as properties['percent']). Meta ad id of a visit: properties['__query.utm_content']. device_id rotates daily. Backend purchase events have sdk_name='node'. At most ${MAX_ROWS} rows come back: aggregate.`,
        shape: {
          sql: z.string().describe('The SELECT query'),
        },
        run: async ({ sql }: { sql: string }) => {
          const err = checkClickhouseSql(sql);
          if (err) throw new Error(`query rejected: ${err}`);
          const rows = await this.clickhouse.query<Record<string, unknown>>(
            sql.trim().replace(/;\s*$/, ''),
            {},
          );
          return {
            rows: rows.slice(0, MAX_ROWS),
            ...(rows.length > MAX_ROWS
              ? { note: `${rows.length} rows, first ${MAX_ROWS} shown` }
              : {}),
          };
        },
      },
      {
        name: 'query_data',
        description: `Read-only Mongo aggregation on our synced data, for what the named tools don't answer. Collections: ${QUERYABLE.join(', ')}. Main fields — pm_meta_daily (one row per ad per IST day): date 'YYYY-MM-DD', adId, adsetId, campaignId, spend, impressions, reach, frequency, clicks, linkClicks, landingPageViews, metaPurchases, metaPurchaseValue, videoPlays3s, thruPlays, actions{}. pm_meta_breakdowns (per ad set per day): date, adsetId, campaignId, breakdown ('region'|'age_gender'|'placement'|'device'), key, same metrics. pm_orders: day, product, confirmed, adminCreated, netRevenue, paymentStatus, paymentMethod, couponCode, newToBusiness, attribution.metaLast.{adId,adsetId,campaignId}. pm_visitor_days (one row per website visitor per day): day, product, landingPath, maxScroll, activeSecondsLanding, steps.<step>.count, payments, metaAd.last.{adId,adsetId,campaignId}. pm_meta_entities: level, entityId, name, campaignId, adsetId, status, effectiveStatus, dailyBudget, optimizationGoal, learningStage, targetingSummary, creative. Dates are strings: filter on date/day, e.g. {$match:{date:{$gte:'2026-11-20'}}}. tenantId is added for you; at most ${MAX_ROWS} results: group, don't list rows.`,
        shape: {
          collection: z.string(),
          pipeline: z
            .array(z.record(z.string(), z.any()))
            .describe('Aggregation stages, e.g. [{"$match":…},{"$group":…}]'),
        },
        run: async ({
          collection,
          pipeline,
        }: {
          collection: string;
          pipeline: Record<string, unknown>[];
        }) => {
          const err = checkPipeline(collection, pipeline);
          if (err) throw new Error(`pipeline rejected: ${err}`);
          const rows = await this.conn
            .db!.collection(collection)
            .aggregate(
              [
                { $match: { tenantId: this.env.tenantId } },
                ...pipeline,
                { $limit: MAX_ROWS + 1 },
              ],
              { maxTimeMS: 20_000 },
            )
            .toArray();
          return {
            rows: rows.slice(0, MAX_ROWS),
            ...(rows.length > MAX_ROWS
              ? { note: `more than ${MAX_ROWS} rows; group or narrow` }
              : {}),
          };
        },
      },
    ];
  }
}
