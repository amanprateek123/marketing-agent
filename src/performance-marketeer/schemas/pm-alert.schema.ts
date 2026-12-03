import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

/**
 * Every alert the hourly watcher sent (D-45). Stops the same alert repeating
 * every hour, and is the record later steps learn from (what was flagged, what
 * the owner did about it).
 */
@Schema({ collection: 'pm_alerts', timestamps: true })
export class PmAlertDoc {
  @Prop({ required: true }) tenantId: string;
  /** e.g. 'fatigue:<adId>', 'scale:<adsetId>' */
  @Prop({ required: true }) key: string;
  @Prop({ required: true }) kind: string;
  @Prop({ default: '' }) campaignId: string;
  @Prop({ default: '' }) campaignName: string;
  @Prop({ default: '' }) text: string;
  @Prop({ type: Object, default: {} }) facts: Record<string, unknown>;
  @Prop({ required: true }) sentAt: Date;
  /** Telegram message id, for replies and buttons later. */
  @Prop({ type: Number, default: null }) telegramMessageId: number | null;
}
export type PmAlertDocument = HydratedDocument<PmAlertDoc>;
export const PmAlertSchema = SchemaFactory.createForClass(PmAlertDoc);
PmAlertSchema.index({ tenantId: 1, key: 1, sentAt: -1 });
PmAlertSchema.index({ tenantId: 1, campaignId: 1, sentAt: -1 });
