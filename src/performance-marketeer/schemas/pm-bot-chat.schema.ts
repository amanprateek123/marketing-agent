import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

/**
 * Every question the team asked the Telegram bot and what it answered (D-45).
 * Gives follow-up replies their context, and is what later steps learn from.
 */
@Schema({ collection: 'pm_bot_chats', timestamps: true })
export class PmBotChat {
  @Prop({ required: true }) tenantId: string;
  @Prop({ required: true }) kind: 'why' | 'ask' | 'ideas' | 'deep';
  @Prop({ default: '' }) campaignId: string;
  @Prop({ default: '' }) campaignName: string;
  @Prop({ default: '' }) user: string;
  @Prop({ default: '' }) question: string;
  @Prop({ default: '' }) answer: string;
  @Prop({ default: '' }) model: string;
  @Prop({ type: Object, default: null }) usage: Record<string, any> | null;
  /** Tool calls the agent made (tool, args, ok, ms). */
  @Prop({ type: [Object], default: [] })
  steps: { tool: string; args: unknown; ok: boolean; ms: number }[];
  /** Telegram ids: the question, and the bot's answer (replies to it continue this chat). */
  @Prop({ type: Number, default: null }) questionMessageId: number | null;
  @Prop({ type: Number, default: null }) answerMessageId: number | null;
  /** /deep only: the AI analyst run date, and whether the result was posted. */
  @Prop({ default: '' }) runDate: string;
  @Prop({ default: '' }) status: '' | 'waiting' | 'posted' | 'failed';
}
export type PmBotChatDocument = HydratedDocument<PmBotChat>;
export const PmBotChatSchema = SchemaFactory.createForClass(PmBotChat);
PmBotChatSchema.index({ tenantId: 1, answerMessageId: 1 });
PmBotChatSchema.index({ tenantId: 1, kind: 1, status: 1 });
