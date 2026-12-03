/**
 * Telegram bot (D-45, B2): pure parts. Turning an update into what the team
 * asked for, finding the campaign a question is about, formatting answers.
 */
import { tgEscape } from '../clients/pm-telegram.client';

export type BotIntent =
  | {
      type: 'why';
      campaignId: string;
      callbackId: string;
      messageId: number;
      user: string;
    }
  | {
      type: 'ideas';
      campaignId: string;
      callbackId: string;
      messageId: number;
      user: string;
    }
  | { type: 'ideas_for'; text: string; messageId: number; user: string }
  | {
      type: 'ask';
      text: string;
      messageId: number;
      replyTo: number | null;
      user: string;
    }
  | { type: 'deep'; text: string; messageId: number; user: string }
  | { type: 'help'; messageId: number }
  | { type: 'cost'; messageId: number };

/**
 * What an update asks for, or null to ignore it. Only the team group counts,
 * and only messages sent after the bot started (Telegram replays old ones).
 */
export function parseUpdate(
  u: any,
  ctx: { chatId: string; botUsername: string; startedAt: number },
): BotIntent | null {
  const user = (m: any) => m?.from?.username || m?.from?.first_name || '';
  const cq = u.callback_query;
  if (cq) {
    if (String(cq.message?.chat?.id) !== ctx.chatId) return null;
    const m = /^(why|ideas):(\d+)$/.exec(cq.data ?? '');
    return m
      ? {
          type: m[1] as 'why' | 'ideas',
          campaignId: m[2],
          callbackId: cq.id,
          messageId: cq.message.message_id,
          user: user(cq),
        }
      : null;
  }
  const msg = u.message;
  if (!msg?.text || String(msg.chat?.id) !== ctx.chatId) return null;
  if (msg.date * 1000 < ctx.startedAt - 60_000) return null;
  const bot = ctx.botUsername.toLowerCase();
  const text: string = msg.text.trim();
  const cmd = /^\/(\w+)(?:@(\w+))?\s*([\s\S]*)$/.exec(text);
  if (cmd) {
    if (cmd[2] && cmd[2].toLowerCase() !== bot) return null; // another bot's command
    const [, name, , rest] = cmd;
    if (name === 'ideas')
      return {
        type: 'ideas_for',
        text: rest.trim(),
        messageId: msg.message_id,
        user: user(msg),
      };
    if (name === 'deep')
      return {
        type: 'deep',
        text: rest.trim(),
        messageId: msg.message_id,
        user: user(msg),
      };
    if (name === 'ask')
      return rest.trim()
        ? {
            type: 'ask',
            text: rest.trim(),
            messageId: msg.message_id,
            replyTo: msg.reply_to_message?.message_id ?? null,
            user: user(msg),
          }
        : { type: 'help', messageId: msg.message_id };
    if (name === 'cost') return { type: 'cost', messageId: msg.message_id };
    if (name === 'start' || name === 'help')
      return { type: 'help', messageId: msg.message_id };
    return null;
  }
  const mention = new RegExp(`@${bot}\\b`, 'i');
  const replyToBot =
    msg.reply_to_message?.from?.username?.toLowerCase() === bot;
  if (!mention.test(text) && !replyToBot) return null;
  return {
    type: 'ask',
    text: text.replace(mention, '').trim(),
    messageId: msg.message_id,
    replyTo: replyToBot ? msg.reply_to_message.message_id : null,
    user: user(msg),
  };
}

const tokens = (s: string) =>
  s
    .toLowerCase()
    .split(/[^a-z0-9ऀ-ॿ]+/)
    .filter((t) => t.length >= 2 || /\d/.test(t));

/**
 * The campaign a question names: by id, else by the most name words in the
 * text (at least 2, and no tie). `candidates` lists the tied or closest ones.
 */
export function matchCampaign(
  text: string,
  camps: { id: string; name: string }[],
): { id: string | null; candidates: { id: string; name: string }[] } {
  const words = new Set(tokens(text));
  const byId = camps.find((c) => words.has(c.id));
  if (byId) return { id: byId.id, candidates: [byId] };
  const scored = camps
    .map((c) => ({
      c,
      score: new Set(tokens(c.name).filter((t) => words.has(t))).size,
    }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  const top = scored[0];
  const tied = scored.filter((x) => x.score === top?.score).map((x) => x.c);
  return {
    id: top && top.score >= 2 && tied.length === 1 ? top.c.id : null,
    candidates: (tied.length ? tied : scored.map((x) => x.c)).slice(0, 8),
  };
}

/** USD prices per 1M tokens (PM_BOT_PRICE_*). */
export interface BotPrice {
  input: number;
  cachedInput: number;
  output: number;
}

/**
 * Cost of one OpenAI call from its usage block. Cached input is billed at the
 * cached rate; output_tokens already includes reasoning tokens.
 */
export function costUsd(usage: any, p: BotPrice): number {
  if (!usage) return 0;
  const input = usage.input_tokens ?? 0;
  const cached = usage.input_tokens_details?.cached_tokens ?? 0;
  const output = usage.output_tokens ?? 0;
  return (
    ((input - cached) * p.input + cached * p.cachedInput + output * p.output) /
    1_000_000
  );
}

/** Model answer (plain text) → Telegram HTML: escaped, section labels in bold. */
export function answerHtml(answer: string) {
  return tgEscape(answer.trim()).replace(
    /^(Why|Fix|Note|Answer|Tired|Idea \d):/gm,
    '<b>$1:</b>',
  );
}

/**
 * Code-built footer for creative ideas, so none of this depends on the model:
 * how big and how old the competitor shortlist is, and Ad Library links only
 * for ads that are really on it. `lastSeen` is when we last collected the ad.
 */
export function creativeFooter(
  text: string,
  today: string,
  shortlist: { adArchiveId: string; competitor: string; lastSeen: string }[],
) {
  // Match the number, not the words around it: the model writes "competitor ad X",
  // "AstroSage ad X" and so on. Ad Library ids are 14–17 digits; our Meta ids are 18.
  const cited = [...new Set(text.match(/(?<!\d)\d{14,17}(?!\d)/g) ?? [])];
  const byId = new Map(shortlist.map((a) => [a.adArchiveId, a.competitor]));
  const unknown = cited.filter((id) => !byId.has(id));
  const days = shortlist.map((a) => a.lastSeen).sort();
  const age = (d: string) =>
    Math.round((Date.parse(today) - Date.parse(d)) / 86_400_000);
  const plural = (n: number, word: string) =>
    `${n} ${word}${n === 1 ? '' : 's'}`;
  const [oldest, newest] = [days[0], days[days.length - 1]];
  const stale = oldest != null && age(oldest) > 7;
  return [
    !oldest
      ? '⚠️ No stored competitor ad had run 30–90 days when last collected, so no idea here is backed by competitor data.'
      : `${stale ? '⚠️ ' : ''}Competitor shortlist: ${plural(shortlist.length, 'ad')} from ${plural(new Set(shortlist.map((a) => a.competitor)).size, 'advertiser')} that had run 30–90 days. Collected ${oldest === newest ? oldest : `${oldest} to ${newest}`} (${age(oldest) <= 0 ? 'today' : `${oldest === newest ? '' : 'oldest '}${plural(age(oldest), 'day')} ago`}).${stale ? ' Some may no longer be running.' : ''}`,
    ...cited
      .filter((id) => byId.has(id))
      .map(
        (id) =>
          `${byId.get(id)}: https://www.facebook.com/ads/library/?id=${id}`,
      ),
    ...(unknown.length
      ? [`⚠️ Not on the competitor shortlist: ${unknown.join(', ')}`]
      : []),
  ].join('\n');
}
