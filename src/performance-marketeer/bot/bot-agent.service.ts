import { Inject, Injectable, Logger } from '@nestjs/common';
import axios from 'axios';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { z } from 'zod';
import { PmJournalService } from '../agent/journal/journal.service';
import { PmLessonsService } from '../agent/lessons/lessons.service';
import { PmPipelineService } from '../agent/pipeline/pm-pipeline.service';
import { PmToolCtx } from '../agent/pm-agent.types';
import { PmCalendarTools } from '../agent/tools/calendar.tools';
import { PmCompetitorTools } from '../agent/tools/competitors.tools';
import { PmCreativeTools } from '../agent/tools/creatives.tools';
import { PmDataTools } from '../agent/tools/data.tools';
import { PmLandingTools } from '../agent/tools/landing.tools';
import { mathsTools } from '../agent/tools/maths.tools';
import { MAX_TOOL_RESULT_CHARS, PmToolDef } from '../agent/tools/pm-tool';
import { pmEnv, PmEnv } from '../pm.config';
import { istDayFromToday } from '../pm.logic';
import { AGENT_INSTRUCTIONS, asksToCheck, imagePaths } from './agent.logic';
import { costUsd } from './bot.logic';
import { PmBotTools } from './bot.tools';

/** Tools that only write the analyst's run files; the bot has no run folder to keep. */
const SKIP = new Set(['write_helper']);
/** Downloads media and can sit through Meta's 60 s rate-limit pauses. */
const SLOW_TOOL_SEC: Record<string, number> = { get_creative: 180 };

export interface AgentStep {
  tool: string;
  args: unknown;
  ok: boolean;
  ms: number;
}

/**
 * The bot's investigating agent (D-45, B2 v2): GPT (PM_BOT_MODEL) with the AI
 * analyst's tools plus guarded raw queries, in a function-calling loop on the
 * OpenAI Responses API. It tests causes before answering; an answer that
 * hands checking back to people is sent back once.
 */
@Injectable()
export class PmBotAgent {
  private readonly logger = new Logger(PmBotAgent.name);

  constructor(
    private readonly pipeline: PmPipelineService,
    private readonly data: PmDataTools,
    private readonly creatives: PmCreativeTools,
    private readonly landing: PmLandingTools,
    private readonly competitors: PmCompetitorTools,
    private readonly calendar: PmCalendarTools,
    private readonly journal: PmJournalService,
    private readonly lessons: PmLessonsService,
    private readonly raw: PmBotTools,
    @Inject(pmEnv.KEY) private readonly env: PmEnv,
  ) {}

  private defs(): PmToolDef[] {
    return [
      ...this.data.defs(),
      ...mathsTools(),
      ...this.creatives.defs(),
      ...this.landing.defs(),
      ...this.competitors.defs(),
      ...this.calendar.defs(),
      ...this.journal.defs(),
      ...this.lessons.defs(),
      ...this.raw.defs(),
    ].filter((d) => !SKIP.has(d.name));
  }

  /**
   * Investigate one question about one campaign. `onStep` reports each tool
   * call (for the live progress message).
   */
  async run(
    campaignId: string,
    question: string,
    opts: {
      prior?: { question: string; answer: string } | null;
      recentAlerts?: string[];
      /** System prompt; defaults to the diagnosis one. */
      instructions?: string;
      /** Tool names this run must not offer. */
      withoutTools?: string[];
      /** After each tool call, and before one starts (`running`). */
      onStep?: (steps: AgentStep[], running?: string) => void;
    } = {},
  ) {
    const brief = await this.pipeline.quickBrief(campaignId);
    if (!brief) throw new Error(`campaign ${campaignId} not found`);
    const defs = this.defs().filter(
      (d) => !opts.withoutTools?.includes(d.name),
    );
    const byName = new Map(defs.map((d) => [d.name, d]));
    const tools = defs.map((d) => ({
      type: 'function',
      name: d.name,
      description: d.description.slice(0, 1000),
      parameters: z.toJSONSchema(z.object(d.shape)),
      strict: false,
    }));
    const dir = mkdtempSync(join(tmpdir(), 'pm-bot-'));
    let ev = 0;
    const ctx: PmToolCtx = {
      tenantId: this.env.tenantId,
      campaignId,
      date: istDayFromToday(),
      dir,
      phase: 'investigate',
      round: 1,
      record: () => Promise.resolve(`ev-${++ev}`),
    };
    const steps: AgentStep[] = [];
    const usage: Record<string, number> = {
      input_tokens: 0,
      cached_tokens: 0,
      output_tokens: 0,
      reasoning_tokens: 0,
    };
    const cost = () =>
      costUsd(
        {
          input_tokens: usage.input_tokens,
          input_tokens_details: { cached_tokens: usage.cached_tokens },
          output_tokens: usage.output_tokens,
        },
        this.env.bot.price,
      );
    const limits = this.env.bot.agent;
    let input: unknown[] = [
      {
        role: 'user',
        content: [
          `Question from the team: ${question}`,
          opts.prior?.question
            ? `\nEarlier in this thread:\nQ: ${opts.prior.question}\nA: ${opts.prior.answer}`
            : '',
          opts.recentAlerts?.length
            ? `\nRecent alerts the watcher sent:\n${opts.recentAlerts.join('\n')}`
            : '',
          `\nToday is ${ctx.date} (IST); data runs to yesterday. Campaign ${campaignId}. Its code-built data pack (ignore "ev-N" markers):\n\n${brief}`,
        ].join('\n'),
      },
    ];
    let prev: string | undefined;
    let sentBack = false;
    try {
      for (let turn = 0; ; turn++) {
        const final =
          turn >= limits.maxTurns || cost() >= limits.maxUsdPerQuestion;
        if (final)
          input.push({
            role: 'user',
            content:
              'Stop investigating now and write the answer from what you found. Put what you could not check under "Couldn\'t verify".',
          });
        const res = await this.responses({
          instructions: opts.instructions ?? AGENT_INSTRUCTIONS,
          input,
          tools,
          previous_response_id: prev,
          tool_choice: final ? 'none' : 'auto',
        });
        usage.input_tokens += res.usage?.input_tokens ?? 0;
        usage.cached_tokens +=
          res.usage?.input_tokens_details?.cached_tokens ?? 0;
        usage.output_tokens += res.usage?.output_tokens ?? 0;
        usage.reasoning_tokens +=
          res.usage?.output_tokens_details?.reasoning_tokens ?? 0;
        prev = res.id;
        const calls = (res.output ?? []).filter(
          (o: any) => o.type === 'function_call',
        );
        if (!calls.length) {
          const text = outputText(res);
          if (!final && !sentBack && asksToCheck(text)) {
            sentBack = true;
            input = [
              {
                role: 'user',
                content:
                  'Your Fix asks the team to check or verify something. Use the tools to check it yourself first, then write the answer again. Only list under "Couldn\'t verify" what no tool can show.',
              },
            ];
            continue;
          }
          if (!text.trim())
            throw new Error(`empty answer (status ${res.status ?? '?'})`);
          return { text, usage, costUsd: cost(), steps };
        }
        input = [];
        const images: string[] = [];
        for (const c of calls) {
          opts.onStep?.(steps, c.name);
          const t0 = Date.now();
          const def = byName.get(c.name);
          let output: string;
          let ok = true;
          let args: unknown = {};
          try {
            if (!def) throw new Error(`unknown tool ${c.name}`);
            args = JSON.parse(c.arguments || '{}');
            // A tool waiting on Meta's request limit can pause for minutes; give up and move on.
            // ponytail: the call keeps running in the background; cancel it if that ever matters.
            let timer: NodeJS.Timeout | undefined;
            const waitSec = Math.max(
              limits.toolTimeoutSec,
              SLOW_TOOL_SEC[c.name] ?? 0,
            );
            const result = await Promise.race([
              def.run(args, ctx),
              new Promise<never>((_, reject) => {
                timer = setTimeout(
                  () =>
                    reject(
                      new Error(
                        `no result in ${waitSec} s (Meta's request limit or a slow source); carry on without it`,
                      ),
                    ),
                  waitSec * 1000,
                );
              }),
            ]).finally(() => clearTimeout(timer));
            images.push(...imagePaths(result));
            output = JSON.stringify(result);
            if (output.length > MAX_TOOL_RESULT_CHARS)
              output =
                output.slice(0, MAX_TOOL_RESULT_CHARS) +
                '…[truncated: narrow the query]';
          } catch (e) {
            ok = false;
            output = `error: ${(e as Error).message}`;
          }
          steps.push({ tool: c.name, args, ok, ms: Date.now() - t0 });
          input.push({
            type: 'function_call_output',
            call_id: c.call_id,
            output,
          });
        }
        if (images.length)
          input.push({
            role: 'user',
            content: [
              {
                type: 'input_text',
                text: 'Images returned by the tools above:',
              },
              ...images.slice(0, 4).map((p) => ({
                type: 'input_image',
                image_url: `data:image/${p.endsWith('.png') ? 'png' : 'jpeg'};base64,${readFileSync(p).toString('base64')}`,
              })),
            ],
          });
        opts.onStep?.(steps);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  private async responses(body: Record<string, unknown>): Promise<any> {
    if (!this.env.bot.openaiApiKey) throw new Error('OPENAI_API_KEY missing');
    try {
      const res = await axios.post(
        'https://api.openai.com/v1/responses',
        {
          model: this.env.bot.model,
          max_output_tokens: 8000,
          parallel_tool_calls: true,
          ...body,
        },
        {
          headers: { Authorization: `Bearer ${this.env.bot.openaiApiKey}` },
          timeout: 180_000,
        },
      );
      return res.data;
    } catch (e: any) {
      if (e.response)
        throw new Error(
          `OpenAI ${e.response.status}: ${e.response.data?.error?.message ?? 'error'}`,
        );
      throw e;
    }
  }
}

function outputText(res: any): string {
  return (
    res.output_text ??
    (res.output ?? [])
      .flatMap((o: any) => o.content ?? [])
      .filter((c: any) => c.type === 'output_text')
      .map((c: any) => c.text)
      .join('')
  );
}
