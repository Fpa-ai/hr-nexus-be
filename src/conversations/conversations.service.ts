import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type {
  ConversationChatTurnResult,
  SessionConversation,
  SessionResponse,
  SessionTopic,
} from '@pulsefeedback/shared';
import { AiService } from '../ai/ai.service';
import { findBlockedMention, normalizeBlockedTopics } from '../ai/topic-guardrail';
import { PrismaService } from '../prisma/prisma.service';
import { ResponsesService } from '../responses/responses.service';
import { SessionsService } from '../sessions/sessions.service';

type ConvoMessage = {
  role: 'user' | 'assistant';
  content: string;
  topicId: string | null;
  createdAt: Date;
};

type TopicSummary = { topicId: string; text: string };

@Injectable()
export class ConversationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessionsService: SessionsService,
    private readonly responsesService: ResponsesService,
    private readonly ai: AiService,
  ) {}

  async getMine(
    sessionId: string,
    actor: { userId: string; orgId: string },
  ): Promise<SessionConversation | null> {
    const doc = await this.prisma.conversation.findUnique({
      where: { sessionId_userId: { sessionId, userId: actor.userId } },
    });
    return doc ? this.toDto(doc) : null;
  }

  async start(
    sessionId: string,
    actor: { userId: string; orgId: string },
  ): Promise<SessionConversation> {
    const session = await this.requireOpenOneOnOne(sessionId, actor);
    const agenda = this.requireTopics(session.topics, session.blockedTopics);

    const existingResponse = await this.responsesService.getMine(
      sessionId,
      actor.userId,
    );
    if (existingResponse) {
      throw new ConflictException('You already completed this session');
    }

    const existing = await this.prisma.conversation.findUnique({
      where: { sessionId_userId: { sessionId, userId: actor.userId } },
    });
    if (existing) {
      if (existing.status === 'completed' || existing.status === 'expired') {
        throw new ConflictException('This conversation is already finished');
      }
      return this.toDto(existing);
    }

    const welcome = session.welcomeMessage?.trim()
      ? session.welcomeMessage.trim()
      : this.ai.welcomeDiscussionMessage({
          title: session.participantTitle?.trim() || session.title,
          topics: agenda,
          tone: session.tone,
        });
    const firstTopicId = agenda[0]?.id ?? null;

    const created = await this.prisma.conversation.create({
      data: {
        orgId: actor.orgId,
        sessionId,
        userId: actor.userId,
        status: 'active',
        currentTopicIndex: 0,
        messages: [
          {
            role: 'assistant',
            content: welcome,
            topicId: firstTopicId,
            createdAt: new Date().toISOString(),
          },
        ],
        topicSummaries: [],
        responseId: null,
      },
    });

    return this.toDto(created);
  }

  async chat(
    sessionId: string,
    actor: { userId: string; orgId: string },
    message: string,
  ): Promise<ConversationChatTurnResult> {
    const text = message.trim();
    if (!text) throw new BadRequestException('Message is required');

    const session = await this.requireOpenOneOnOne(sessionId, actor);
    const topics = this.requireTopics(session.topics, session.blockedTopics);

    const row = await this.prisma.conversation.findUnique({
      where: { sessionId_userId: { sessionId, userId: actor.userId } },
    });
    if (!row) {
      throw new BadRequestException('Start the conversation first');
    }
    if (row.status === 'completed' || row.status === 'expired') {
      throw new ConflictException('This conversation is already finished');
    }

    const messages = this.parseMessages(row.messages);
    const topicSummaries = this.parseSummaries(row.topicSummaries);

    const currentIndex = Math.min(
      Math.max(row.currentTopicIndex ?? 0, 0),
      Math.max(topics.length - 1, 0),
    );
    const currentTopic = topics[currentIndex] ?? null;

    messages.push({
      role: 'user',
      content: text,
      topicId: currentTopic?.id ?? null,
      createdAt: new Date(),
    });

    const turn = await this.ai.employeeDiscussionTurn({
      title: session.title,
      goalPrompt: session.goalPrompt,
      tone: session.tone,
      topics,
      currentTopicIndex: currentIndex,
      messages: messages.map((m) => ({
        role: m.role,
        content: m.content,
        topicId: m.topicId,
      })),
      orgId: actor.orgId,
      blockedTopics: normalizeBlockedTopics(session.blockedTopics),
    });

    if (turn.topicComplete && turn.topicSummary && currentTopic) {
      const already = topicSummaries.some((s) => s.topicId === currentTopic.id);
      if (!already) {
        topicSummaries.push({
          topicId: currentTopic.id,
          text: turn.topicSummary,
        });
      }
    }

    const isLastTopic = currentIndex >= topics.length - 1;
    const agendaDone = Boolean(turn.topicComplete) && isLastTopic;
    const nextIndex =
      turn.topicComplete && !isLastTopic ? currentIndex + 1 : currentIndex;

    const nextTopic = topics[nextIndex] ?? currentTopic;

    messages.push({
      role: 'assistant',
      content: turn.assistantMessage,
      topicId: nextTopic?.id ?? null,
      createdAt: new Date(),
    });

    let response: SessionResponse | null = null;
    let responseId: string | null = row.responseId;
    let status = row.status;

    if (agendaDone) {
      for (const t of topics) {
        if (!topicSummaries.some((s) => s.topicId === t.id)) {
          topicSummaries.push({
            topicId: t.id,
            text: 'Discussed during the AI 1:1 conversation.',
          });
        }
      }
      response = await this.responsesService.submit(sessionId, actor, {
        answers: topicSummaries.map((s) => ({
          topicId: s.topicId,
          text: s.text,
        })),
      });
      status = 'completed';
      responseId = response.id;
    }

    const updated = await this.prisma.conversation.update({
      where: { id: row.id },
      data: {
        status,
        currentTopicIndex: nextIndex,
        messages: this.serializeMessages(messages),
        topicSummaries: topicSummaries as Prisma.InputJsonValue,
        responseId,
      },
    });

    const conversation = this.toDto(updated);

    return {
      conversation,
      assistantMessage: turn.assistantMessage,
      currentTopicIndex: conversation.currentTopicIndex,
      currentTopicTitle: topics[conversation.currentTopicIndex]?.title ?? null,
      topicComplete: turn.topicComplete,
      agendaComplete: agendaDone,
      response,
    };
  }

  private parseMessages(raw: unknown): ConvoMessage[] {
    if (!Array.isArray(raw)) return [];
    return raw.map((m) => {
      const row = m as Record<string, unknown>;
      return {
        role: row.role as 'user' | 'assistant',
        content: String(row.content ?? ''),
        topicId: row.topicId ? String(row.topicId) : null,
        createdAt:
          row.createdAt instanceof Date
            ? row.createdAt
            : new Date(String(row.createdAt ?? Date.now())),
      };
    });
  }

  private serializeMessages(messages: ConvoMessage[]): Prisma.InputJsonValue {
    return messages.map((m) => ({
      ...m,
      createdAt: m.createdAt.toISOString(),
    })) as Prisma.InputJsonValue;
  }

  private parseSummaries(raw: unknown): TopicSummary[] {
    if (!Array.isArray(raw)) return [];
    return raw as TopicSummary[];
  }

  private async requireOpenOneOnOne(
    sessionId: string,
    actor: { userId: string; orgId: string },
  ) {
    const activated = await this.sessionsService.softActivateIfDue(sessionId);
    if (!activated) throw new NotFoundException('Session not found');
    if (activated.orgId !== actor.orgId) {
      throw new ForbiddenException('Session is in another organization');
    }
    if (activated.type !== 'one_on_one') {
      throw new BadRequestException('AI chat is only for 1:1 sessions');
    }
    const closedReason = this.sessionsService.notAcceptingReason(activated);
    if (closedReason) throw new BadRequestException(closedReason);
    if (!this.sessionsService.isUserAssigned(activated, actor.userId)) {
      throw new ForbiddenException('You are not assigned to this session');
    }
    return activated;
  }

  private requireTopics(topics: SessionTopic[], blockedTopics?: string[]): SessionTopic[] {
    const blocked = normalizeBlockedTopics(blockedTopics);
    const sorted = this.sortedTopics(topics).filter((t) => !findBlockedMention(t.title, blocked));
    if (!sorted.length) {
      throw new BadRequestException('This session has no discussion topics yet');
    }
    return sorted;
  }

  private sortedTopics(topics: SessionTopic[]): SessionTopic[] {
    return [...(topics ?? [])].sort((a, b) => a.order - b.order);
  }

  private toDto(d: {
    id: string;
    orgId: string;
    sessionId: string;
    userId: string;
    status: string;
    currentTopicIndex: number;
    messages: unknown;
    topicSummaries: unknown;
    responseId: string | null;
    createdAt: Date;
    updatedAt: Date;
  }): SessionConversation {
    const createdAt = d.createdAt.toISOString();
    const updatedAt = d.updatedAt.toISOString();

    return {
      id: d.id,
      orgId: d.orgId,
      sessionId: d.sessionId,
      userId: d.userId,
      status: d.status as SessionConversation['status'],
      currentTopicIndex: d.currentTopicIndex,
      messages: Array.isArray(d.messages)
        ? (d.messages as Array<Record<string, unknown>>).map((m) => ({
            role: m.role as 'user' | 'assistant',
            content: String(m.content ?? ''),
            topicId: m.topicId ? String(m.topicId) : null,
            createdAt: String(m.createdAt ?? createdAt),
          }))
        : [],
      topicSummaries: Array.isArray(d.topicSummaries)
        ? (d.topicSummaries as SessionConversation['topicSummaries'])
        : [],
      responseId: d.responseId,
      createdAt,
      updatedAt,
    };
  }
}