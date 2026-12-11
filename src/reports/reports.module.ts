import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AiModule } from '../ai/ai.module';
import { AuthModule } from '../auth/auth.module';
import { Response, ResponseSchema } from '../schemas/response.schema';
import {
  SessionReportEntity,
  SessionReportSchema,
} from '../schemas/session-report.schema';
import { SessionsModule } from '../sessions/sessions.module';
import { TemplatesModule } from '../templates/templates.module';
import { ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';

@Module({
  imports: [
    AuthModule,
    AiModule,
    SessionsModule,
    TemplatesModule,
    MongooseModule.forFeature([
      { name: SessionReportEntity.name, schema: SessionReportSchema },
      { name: Response.name, schema: ResponseSchema },
    ]),
  ],
  controllers: [ReportsController],
  providers: [ReportsService],
  exports: [ReportsService],
})
export class ReportsModule {}
