import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '../auth/auth.module';
import { ContactsModule } from '../contacts/contacts.module';
import { TemplatesModule } from '../templates/templates.module';
import { Session, SessionSchema } from '../schemas/session.schema';
import {
  KnowledgeCollectionEntity,
  KnowledgeCollectionSchema,
} from '../schemas/knowledge-collection.schema';
import {
  PublicSessionsController,
  SessionsController,
} from './sessions.controller';
import { SessionsService } from './sessions.service';

@Module({
  imports: [
    AuthModule,
    ContactsModule,
    TemplatesModule,
    MongooseModule.forFeature([
      { name: Session.name, schema: SessionSchema },
      { name: KnowledgeCollectionEntity.name, schema: KnowledgeCollectionSchema },
    ]),
  ],
  controllers: [SessionsController, PublicSessionsController],
  providers: [SessionsService],
  exports: [SessionsService],
})
export class SessionsModule {}
