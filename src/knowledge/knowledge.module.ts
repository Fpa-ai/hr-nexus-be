import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { EmbeddingModule } from '../ai/embedding/embedding.module';
import { KnowledgeController } from './knowledge.controller';
import { KnowledgeService } from './knowledge.service';
import { KnowledgeCollectionController } from './knowledge-collection.controller';
import { KnowledgeCollectionService } from './knowledge-collection.service';
import { KnowledgeFeedbackController } from './knowledge-feedback.controller';
import { KnowledgeFeedbackService } from './knowledge-feedback.service';
import { KnowledgeWebApprovalController } from './knowledge-web-approval.controller';
import { KnowledgeWebApprovalService } from './knowledge-web-approval.service';
import { MALWARE_SCAN_PROVIDER, NoopMalwareScanProvider } from './malware-scan-provider';

@Module({
  imports: [AuthModule, EmbeddingModule],
  controllers: [
    KnowledgeController,
    KnowledgeWebApprovalController,
    KnowledgeCollectionController,
    KnowledgeFeedbackController,
  ],
  providers: [
    KnowledgeService,
    KnowledgeWebApprovalService,
    KnowledgeCollectionService,
    KnowledgeFeedbackService,
    { provide: MALWARE_SCAN_PROVIDER, useClass: NoopMalwareScanProvider },
  ],
  exports: [
    KnowledgeService,
    KnowledgeWebApprovalService,
    KnowledgeCollectionService,
    KnowledgeFeedbackService,
  ],
})
export class KnowledgeModule {}