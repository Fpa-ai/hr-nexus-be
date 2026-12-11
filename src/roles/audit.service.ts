import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

export interface AuditInput {
  orgId: string;
  action: string;
  actorId: string;
  targetUserId?: string;
  targetRoleId?: string;
  detail?: Record<string, unknown>;
}

@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Records an API action. Never throws: the change it describes has already been applied, so
   * failing the request here would only make the caller retry a completed operation.
   */
  async record(input: AuditInput): Promise<void> {
    try {
      await this.prisma.rbacAuditEvent.create({
        data: {
          orgId: input.orgId,
          action: input.action,
          actorKind: 'user',
          actorId: input.actorId,
          targetUserId: input.targetUserId,
          targetRoleId: input.targetRoleId,
          detail:
            input.detail === undefined
              ? undefined
              : (input.detail as Prisma.InputJsonValue),
        },
      });
    } catch (err) {
      this.logger.error(
        `Failed to write audit event ${input.action}: ${String(err)}`,
      );
    }
  }
}