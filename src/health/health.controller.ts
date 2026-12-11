import { Controller, Get } from '@nestjs/common';
import type { ApiHealth } from '@pulsefeedback/shared';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';

@Controller('health')
export class HealthController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  @Get()
  async check(): Promise<ApiHealth> {
    let postgresReady = false;
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      postgresReady = true;
    } catch {
      postgresReady = false;
    }
    const redisReady = await this.redis.ping();

    const postgres = postgresReady ? 'up' : 'down';
    const redis = redisReady ? 'up' : 'down';
    const status = postgresReady && redisReady ? 'ok' : 'degraded';

    return {
      status,
      service: 'hr-nexus-ai-api',
      postgres,
      redis,
      timestamp: new Date().toISOString(),
    };
  }
}