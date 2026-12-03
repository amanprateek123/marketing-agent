import { Inject, Injectable } from '@nestjs/common';
import axios from 'axios';
import { pmEnv, PmEnv } from '../pm.config';

/** Telegram Bot API for the team's alerts group (D-45). Never logs the URL: it holds the bot token. */
@Injectable()
export class PmTelegramClient {
  constructor(@Inject(pmEnv.KEY) private readonly env: PmEnv) {}

  get configured() {
    return Boolean(this.env.telegram.botToken && this.env.telegram.chatId);
  }

  get chatId() {
    return this.env.telegram.chatId;
  }

  async call<T = any>(
    method: string,
    body: Record<string, unknown> = {},
    timeoutMs = 30_000,
  ): Promise<T> {
    try {
      const res = await axios.post(
        `https://api.telegram.org/bot${this.env.telegram.botToken}/${method}`,
        body,
        { timeout: timeoutMs },
      );
      return res.data?.result as T;
    } catch (e: any) {
      throw new Error(
        `Telegram ${method} failed: ${e.response?.status ?? ''} ${e.response?.data?.description ?? e.code ?? 'network error'}`,
      );
    }
  }

  /** One HTML message to the group; returns its message id. */
  async send(
    text: string,
    opts: { replyTo?: number; buttons?: { text: string; data: string }[] } = {},
  ): Promise<number | null> {
    const msg = await this.call<{ message_id: number }>('sendMessage', {
      chat_id: this.chatId,
      text: text.length > 4000 ? `${text.slice(0, 3990)}…` : text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...(opts.replyTo
        ? {
            reply_parameters: {
              message_id: opts.replyTo,
              allow_sending_without_reply: true,
            },
          }
        : {}),
      ...(opts.buttons?.length
        ? {
            reply_markup: {
              inline_keyboard: [
                opts.buttons.map((b) => ({
                  text: b.text,
                  callback_data: b.data,
                })),
              ],
            },
          }
        : {}),
    });
    return msg?.message_id ?? null;
  }
}

export const tgEscape = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
