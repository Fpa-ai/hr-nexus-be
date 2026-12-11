import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import type { SessionReport } from '@pulsefeedback/shared';

export type SessionReportDocument = HydratedDocument<SessionReportEntity>;

/**
 * The latest generated findings for a completed survey. One document per (org, session):
 * regenerating replaces the findings and bumps `version`.
 */
@Schema({ timestamps: true, collection: 'session_reports' })
export class SessionReportEntity {
  @Prop({ type: Types.ObjectId, ref: 'Organization', required: true, index: true })
  orgId!: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'Session', required: true })
  sessionId!: Types.ObjectId;

  @Prop({ required: true })
  sessionTitle!: string;

  @Prop({ type: String, default: null })
  templateId!: string | null;

  @Prop({ required: true })
  templateName!: string;

  @Prop({ type: String, enum: ['summary', 'themes', 'scores', 'custom'], default: 'summary' })
  templateKind!: SessionReport['templateKind'];

  @Prop({ type: String, enum: ['openai', 'heuristic'], required: true })
  source!: SessionReport['source'];

  @Prop({ type: Number, default: 1 })
  version!: number;

  @Prop({ type: Date, required: true })
  generatedAt!: Date;

  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  generatedBy!: Types.ObjectId;

  @Prop({ type: Object, required: true })
  participation!: SessionReport['participation'];

  @Prop({ default: '' })
  executiveSummary!: string;

  @Prop({ type: [Object], default: [] })
  themes!: SessionReport['themes'];

  @Prop({ type: [Object], default: [] })
  topicFindings!: SessionReport['topicFindings'];

  @Prop({ type: [String], default: [] })
  recommendedActions!: string[];
}

export const SessionReportSchema = SchemaFactory.createForClass(SessionReportEntity);
SessionReportSchema.index({ orgId: 1, sessionId: 1 }, { unique: true });
