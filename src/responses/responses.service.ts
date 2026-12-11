import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  sessionJoinPath,
  type EmployeeAssignment,
  type SessionResponse,
} from '@pulsefeedback/shared';
import { PrismaService } from '../prisma/prisma.service';
import { SessionsService } from '../sessions/sessions.service';
import { SubmitResponseDto } from './dto/submit-response.dto';

@Injectable()
export class ResponsesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessionsService: SessionsService,
  ) {}

  async listAssignments(userId: string, orgId: string): Promise<EmployeeAssignment[]> {
    await this.prisma.session.updateMany({
      where: {
        orgId,
        status: 'scheduled',
        startAt: { lte: new Date() },
        assignedUserIds: { has: userId },
      },
      data: { status: 'ongoing' },
    });

    const sessions = await this.prisma.session.findMany({
      where: {
        orgId,
        status: { in: ['ongoing', 'scheduled'] },
        assignedUserIds: { has: userId },
      },
      orderBy: { endAt: 'asc' },
    });

    const submitted = await this.prisma.response.findMany({
      where: {
        userId,
        sessionId: { in: sessions.map((s) => s.id) },
      },
      select: { sessionId: true },
    });
    const done = new Set(submitted.map((r) => r.sessionId));

    return sessions.map((s) => ({
      id: s.id,
      title: s.title,
      type: s.type as EmployeeAssignment['type'],
      status: s.status as EmployeeAssignment['status'],
      endAt: s.endAt ? s.endAt.toISOString() : null,
      topicsCount: Array.isArray(s.topics) ? (s.topics as unknown[]).length : 0,
      completedByMe: done.has(s.id),
      joinPath: sessionJoinPath({ id: s.id, type: s.type as 'one_on_one' | 'survey' }),
    }));
  }

  async getMine(sessionId: string, userId: string): Promise<SessionResponse | null> {
    const doc = await this.prisma.response.findUnique({
      where: { sessionId_userId: { sessionId, userId } },
    });
    return doc ? this.toDto(doc) : null;
  }

  async submit(
    sessionId: string,
    actor: { userId: string; orgId: string },
    dto: SubmitResponseDto,
  ): Promise<SessionResponse> {
    const activated = await this.sessionsService.softActivateIfDue(sessionId);
    if (!activated) throw new NotFoundException('Session not found');
    if (activated.orgId !== actor.orgId) {
      throw new ForbiddenException('Session is in another organization');
    }
    const closedReason = this.sessionsService.notAcceptingReason(activated);
    if (closedReason) throw new BadRequestException(closedReason);

    if (!this.sessionsService.isUserAssigned(activated, actor.userId)) {
      throw new ForbiddenException('You are not assigned to this session');
    }

    const existing = await this.prisma.response.findUnique({
      where: { sessionId_userId: { sessionId, userId: actor.userId } },
    });
    if (existing) {
      throw new ConflictException(
        'You already submitted a response for this session',
      );
    }

    let created;
    try {
      created = await this.prisma.response.create({
        data: {
          orgId: actor.orgId,
          sessionId,
          userId: actor.userId,
          answers: dto.answers.map((a) => ({
            topicId: a.topicId,
            text: a.text.trim(),
          })) as Prisma.InputJsonValue,
          submittedAt: new Date(),
        },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException('You already submitted a response for this session');
      }
      throw err;
    }

    await this.bumpProgress(sessionId);

    return this.toDto(created);
  }

  private async bumpProgress(sessionId: string) {
    const session = await this.prisma.session.findUnique({ where: { id: sessionId } });
    if (!session) return;

    const progress = session.progress as {
      invited?: number;
      completed?: number;
      percent?: number;
      health?: string;
    };
    const invited = Math.max(progress?.invited ?? 0, 1);
    const completed = (progress?.completed ?? 0) + 1;
    const percent = Math.min(100, Math.round((completed / invited) * 100));
    const health =
      percent >= 100 ? 'done' : percent < 40 ? 'behind' : ('on_track' as const);

    await this.prisma.session.update({
      where: { id: sessionId },
      data: {
        progress: { invited, completed, percent, health },
        ...(percent >= 100 && session.status === 'ongoing'
          ? { status: 'completed' }
          : {}),
      },
    });
  }

  private toDto(d: {
    id: string;
    orgId: string;
    sessionId: string;
    userId: string;
    answers: unknown;
    submittedAt: Date;
    createdAt: Date;
  }): SessionResponse {
    return {
      id: d.id,
      orgId: d.orgId,
      sessionId: d.sessionId,
      userId: d.userId,
      answers: Array.isArray(d.answers)
        ? (d.answers as SessionResponse['answers'])
        : [],
      submittedAt: d.submittedAt.toISOString(),
    };
  }
}