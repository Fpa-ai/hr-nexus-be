import type { Session } from '@prisma/client';
import type { FeedbackSession } from '@pulsefeedback/shared';
import { normalizeBlockedTopics } from '../ai/topic-guardrail';

export function sessionToFeedbackSession(row: Session): FeedbackSession {
  const progress = (row.progress as unknown as FeedbackSession['progress']) ?? {
    invited: 0,
    completed: 0,
    percent: 0,
    health: 'no_schedule' as const,
  };
  const invitation = (row.invitation as {
    subject?: string;
    header?: string;
    body?: string;
  }) ?? { subject: '', header: '', body: '' };

  return {
    id: row.id,
    orgId: row.orgId,
    title: row.title,
    type: row.type as FeedbackSession['type'],
    status: row.status as FeedbackSession['status'],
    startAt: row.startAt ? row.startAt.toISOString() : null,
    endAt: row.endAt ? row.endAt.toISOString() : null,
    createdBy: row.createdBy,
    createdByName: row.createdByName,
    campaignId: row.campaignId,
    progress,
    favorite: row.favorite,
    participantCount: progress.invited,
    topics: Array.isArray(row.topics)
      ? (row.topics as unknown as FeedbackSession['topics'])
      : [],
    goalPrompt: row.goalPrompt,
    wizardStep: (row.wizardStep as FeedbackSession['wizardStep']) ?? 'choose_type',
    entryMode: (row.entryMode as FeedbackSession['entryMode']) ?? 'blank',
    tone: row.tone,
    reportTemplateId: row.reportTemplateId,
    participantIds: row.participantIds,
    assignedUserIds: row.assignedUserIds,
    participantTitle: row.participantTitle,
    participantDescription: row.participantDescription,
    welcomeMessage: row.welcomeMessage,
    anonymous: row.anonymous,
    invitation: {
      subject: invitation.subject ?? '',
      header: invitation.header ?? '',
      body: invitation.body ?? '',
    },
    engagementMetrics: row.engagementMetrics,
    knowledgeCollectionIds: row.knowledgeCollectionIds,
    blockedTopics: normalizeBlockedTopics(row.blockedTopics),
    sessionTemplateId: row.sessionTemplateId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}