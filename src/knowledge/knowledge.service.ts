import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, type KnowledgeSource } from '@prisma/client';
import { createHash, randomUUID } from 'crypto';
import { URL } from 'url';
import type {
  KbSurface,
  KnowledgeAuditAction,
  KnowledgeAuditEvent as KnowledgeAuditEventDto,
  KnowledgeChunk as KnowledgeChunkDto,
  KnowledgeSource as KnowledgeSourceDto,
} from '@pulsefeedback/shared';
import { isDbId } from '../prisma/id.util';
import { PrismaService } from '../prisma/prisma.service';
import { DeleteKnowledgeSourceDto } from './dto/delete-source.dto';
import { SupersedeKnowledgeSourceDto } from './dto/supersede-source.dto';
import { UpdateKnowledgeSourceDto } from './dto/update-source.dto';
import { UploadKnowledgeSourceDto } from './dto/upload-source.dto';
import {
  DEFAULT_DOCX_EXTRACTION_LIMITS,
  DEFAULT_PDF_EXTRACTION_LIMITS,
  DOCX_MIME_TYPE,
  DocumentExtractionError,
  PDF_MIME_TYPE,
  extractDocxChunks,
  extractPdfChunks,
  looksLikeDocx,
  looksLikePdf,
} from './knowledge-document-extraction.util';
import { IngestWebPageDto } from './dto/ingest-web-page.dto';
import { KnowledgeWebApprovalService } from './knowledge-web-approval.service';
import { KnowledgeCollectionService } from './knowledge-collection.service';
import { extractWebPageChunks, MAX_WEB_EXTRACTED_CHARS_DEFAULT } from './knowledge-web-extraction.util';
import { DEFAULT_WEB_FETCH_LIMITS, fetchApprovedWebPage } from './web-fetch.util';
import { WebFetchError } from './web-ssrf-guard.util';
import { chunkText, looksLikeBinary, type ExtractedChunk } from './knowledge-text.util';
import { MALWARE_SCAN_PROVIDER, type MalwareScanProvider } from './malware-scan-provider';
import { EMBEDDING_PROVIDER, type EmbeddingProvider } from '../ai/embedding/embedding-provider';

const WEB_PAGE_MIME_TYPE = 'text/html';
const ALLOWED_MIME_TYPES = ['text/plain', 'text/markdown', PDF_MIME_TYPE, DOCX_MIME_TYPE];
const DEFAULT_MAX_UPLOAD_BYTES = 2 * 1024 * 1024; // 2MB

const DELETABLE_STATUSES = ['archived', 'superseded', 'failed', 'deleted'] as const;

export type UploadResult = { source: KnowledgeSourceDto; duplicate: boolean };

@Injectable()
export class KnowledgeService {
  private readonly logger = new Logger(KnowledgeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly webApprovals: KnowledgeWebApprovalService,
    private readonly collections: KnowledgeCollectionService,
    @Inject(EMBEDDING_PROVIDER) private readonly embeddings: EmbeddingProvider,
    @Inject(MALWARE_SCAN_PROVIDER) private readonly malwareScan: MalwareScanProvider,
  ) {}

  private async recordAudit(
    orgId: string,
    sourceId: string | null,
    actorUserId: string,
    action: KnowledgeAuditAction,
    outcome: string,
    metadata: Record<string, string | number | boolean | null> | null = null,
  ): Promise<void> {
    try {
      await this.prisma.knowledgeAuditEvent.create({
        data: {
          orgId,
          sourceId,
          actorUserId,
          action,
          outcome,
          metadata: metadata ?? Prisma.JsonNull,
        },
      });
    } catch {
      this.logger.warn(`Failed to record knowledge audit event "${action}" for source ${String(sourceId)}.`);
    }
  }

  private safeUrlForAudit(rawUrl: string): string {
    try {
      const url = new URL(rawUrl);
      return `${url.protocol}//${url.host}${url.pathname}`;
    } catch {
      return '(unparseable url)';
    }
  }

  private async assertOwnerInOrg(orgId: string, ownerUserId: string): Promise<string> {
    if (!isDbId(ownerUserId)) {
      throw new BadRequestException('ownerUserId must be a user in this organization.');
    }
    const exists = await this.prisma.user.findFirst({
      where: { id: ownerUserId, orgId },
      select: { id: true },
    });
    if (!exists) throw new BadRequestException('ownerUserId must be a user in this organization.');
    return ownerUserId;
  }

  private async assertRolesInOrg(orgId: string, roleIds: string[]): Promise<string[]> {
    if (roleIds.length === 0) return [];
    const ids = roleIds.filter((id) => isDbId(id));
    if (ids.length !== roleIds.length) {
      throw new BadRequestException('accessRoleIds must all be roles that belong to this organization.');
    }
    const count = await this.prisma.role.count({
      where: { orgId, id: { in: ids } },
    });
    if (count !== ids.length) {
      throw new BadRequestException('accessRoleIds must all be roles that belong to this organization.');
    }
    return ids;
  }

  private async embedPendingChunks(
    orgId: string,
    pending: { id: string; text: string }[],
  ): Promise<number> {
    if (!pending.length) return 0;
    const vectors = await this.embeddings.embed(pending.map((c) => c.text));
    const ops = pending
      .map((c, i) => ({ id: c.id, vector: vectors[i] }))
      .filter((x): x is { id: string; vector: number[] } => Array.isArray(x.vector));

    await Promise.all(
      ops.map(({ id, vector }) =>
        this.prisma.knowledgeChunk.updateMany({
          where: { id, orgId },
          data: {
            embedding: vector as unknown as Prisma.InputJsonValue,
            embeddingModel: this.embeddings.modelName,
            embeddedAt: new Date(),
          },
        }),
      ),
    );
    return ops.length;
  }

  private maxUploadBytes(): number {
    const configured = this.config.get<string>('KB_MAX_UPLOAD_BYTES');
    const parsed = configured ? Number(configured) : NaN;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_UPLOAD_BYTES;
  }

  private allowedMimeTypes(): string[] {
    const configured = this.config.get<string>('KB_ALLOWED_MIME_TYPES');
    if (!configured) return ALLOWED_MIME_TYPES;
    const list = configured.split(',').map((s) => s.trim()).filter(Boolean);
    return list.length ? list : ALLOWED_MIME_TYPES;
  }

  private configuredNumber(key: string, fallback: number): number {
    const configured = this.config.get<string>(key);
    const parsed = configured ? Number(configured) : NaN;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  }

  private pdfExtractionLimits() {
    return {
      maxPages: this.configuredNumber('KB_MAX_PDF_PAGES', DEFAULT_PDF_EXTRACTION_LIMITS.maxPages),
      maxExtractedChars: this.configuredNumber(
        'KB_MAX_EXTRACTED_CHARS',
        DEFAULT_PDF_EXTRACTION_LIMITS.maxExtractedChars,
      ),
      timeoutMs: this.configuredNumber('KB_EXTRACTION_TIMEOUT_MS', DEFAULT_PDF_EXTRACTION_LIMITS.timeoutMs),
    };
  }

  private docxExtractionLimits() {
    return {
      maxExtractedChars: this.configuredNumber(
        'KB_MAX_EXTRACTED_CHARS',
        DEFAULT_DOCX_EXTRACTION_LIMITS.maxExtractedChars,
      ),
      timeoutMs: this.configuredNumber(
        'KB_EXTRACTION_TIMEOUT_MS',
        DEFAULT_DOCX_EXTRACTION_LIMITS.timeoutMs,
      ),
      zip: {
        maxEntries: this.configuredNumber(
          'KB_MAX_DOCX_ZIP_ENTRIES',
          DEFAULT_DOCX_EXTRACTION_LIMITS.zip.maxEntries,
        ),
        maxEntryUncompressedBytes: this.configuredNumber(
          'KB_MAX_DOCX_ENTRY_BYTES',
          DEFAULT_DOCX_EXTRACTION_LIMITS.zip.maxEntryUncompressedBytes,
        ),
        maxTotalUncompressedBytes: this.configuredNumber(
          'KB_MAX_DOCX_TOTAL_BYTES',
          DEFAULT_DOCX_EXTRACTION_LIMITS.zip.maxTotalUncompressedBytes,
        ),
        maxCompressionRatio: this.configuredNumber(
          'KB_MAX_DOCX_COMPRESSION_RATIO',
          DEFAULT_DOCX_EXTRACTION_LIMITS.zip.maxCompressionRatio,
        ),
      },
    };
  }

  private webFetchLimits() {
    return {
      maxRedirects: this.configuredNumber('KB_WEB_MAX_REDIRECTS', DEFAULT_WEB_FETCH_LIMITS.maxRedirects),
      maxResponseBytes: this.configuredNumber(
        'KB_WEB_MAX_RESPONSE_BYTES',
        DEFAULT_WEB_FETCH_LIMITS.maxResponseBytes,
      ),
      timeoutMs: this.configuredNumber('KB_WEB_FETCH_TIMEOUT_MS', DEFAULT_WEB_FETCH_LIMITS.timeoutMs),
    };
  }

  private webExtractionMaxChars(): number {
    return this.configuredNumber('KB_WEB_MAX_EXTRACTED_CHARS', MAX_WEB_EXTRACTED_CHARS_DEFAULT);
  }

  private parseOptionalDate(value: string | null | undefined): Date | null {
    if (value === undefined || value === null) return null;
    return new Date(value);
  }

  private assertDateOrdering(effectiveAt: Date | null, expiresAt: Date | null): void {
    if (effectiveAt && expiresAt && expiresAt.getTime() <= effectiveAt.getTime()) {
      throw new BadRequestException('expiresAt must be after effectiveAt.');
    }
  }

  private fileBufferFromSource(source: { fileData: Buffer | Uint8Array | null }): Buffer {
    if (!source.fileData || source.fileData.byteLength === 0) {
      throw new Error('Source has no stored file content.');
    }
    return Buffer.from(source.fileData);
  }

  async upload(
    orgId: string,
    userId: string,
    file: { originalname: string; mimetype: string; size: number; buffer: Buffer },
    dto: UploadKnowledgeSourceDto,
  ): Promise<UploadResult> {
    if (!this.allowedMimeTypes().includes(file.mimetype)) {
      throw new UnsupportedMediaTypeException(
        `Unsupported file type "${file.mimetype}". Allowed: ${this.allowedMimeTypes().join(', ')}.`,
      );
    }
    const maxBytes = this.maxUploadBytes();
    if (file.size > maxBytes) {
      throw new PayloadTooLargeException(
        `File is ${file.size} bytes; the maximum allowed is ${maxBytes} bytes.`,
      );
    }
    if (file.mimetype === PDF_MIME_TYPE) {
      if (!looksLikePdf(file.buffer)) {
        throw new UnsupportedMediaTypeException('This file does not look like a valid PDF.');
      }
    } else if (file.mimetype === DOCX_MIME_TYPE) {
      if (!looksLikeDocx(file.buffer)) {
        throw new UnsupportedMediaTypeException('This file does not look like a valid DOCX document.');
      }
    } else if (looksLikeBinary(file.buffer)) {
      throw new UnsupportedMediaTypeException(
        'This file does not look like plain text or Markdown content.',
      );
    }

    const malwareScanStatus = await this.malwareScan.scan(file.buffer, file.originalname);
    const contentHash = createHash('sha256').update(file.buffer).digest('hex');

    const existing = await this.prisma.knowledgeSource.findFirst({
      where: { orgId, contentHash },
    });
    if (existing) {
      await this.recordAudit(orgId, existing.id, userId, 'duplicate_upload', 'Re-uploaded bytes matched an existing source; no new source was created.');
      return { source: this.toSourceDto(existing), duplicate: true };
    }

    const ownerUserId = dto.ownerUserId ? await this.assertOwnerInOrg(orgId, dto.ownerUserId) : null;
    const accessRoleIds = await this.assertRolesInOrg(orgId, dto.accessRoleIds ?? []);
    const effectiveAt = this.parseOptionalDate(dto.effectiveAt);
    const expiresAt = this.parseOptionalDate(dto.expiresAt);
    const reviewDueAt = this.parseOptionalDate(dto.reviewDueAt);
    this.assertDateOrdering(effectiveAt, expiresAt);
    if (dto.category) {
      await this.collections.assertCategoryAssignable(orgId, dto.category);
    }

    const sourceDoc = await this.prisma.knowledgeSource.create({
      data: {
        orgId,
        title: dto.title?.trim() || file.originalname,
        description: dto.description?.trim() || null,
        status: 'processing',
        uploadedBy: userId,
        originalFilename: file.originalname,
        mimeType: file.mimetype,
        sizeBytes: file.size,
        contentHash,
        fileData: Buffer.from(file.buffer),
        surfaces: dto.surfaces ?? [],
        processingError: null,
        version: 1,
        ownerUserId,
        category: dto.category ?? null,
        accessRoleIds,
        effectiveAt,
        expiresAt,
        reviewDueAt,
        malwareScanStatus,
      },
    });

    await this.recordAudit(orgId, sourceDoc.id, userId, 'uploaded', 'New source uploaded; processing started.');
    await this.processSource(sourceDoc.id, userId);
    const refreshed = await this.prisma.knowledgeSource.findUniqueOrThrow({
      where: { id: sourceDoc.id },
    });
    return { source: this.toSourceDto(refreshed), duplicate: false };
  }

  async ingestApprovedWebPage(
    orgId: string,
    userId: string,
    dto: IngestWebPageDto,
  ): Promise<UploadResult> {
    let fetched: { html: Buffer; finalUrl: string };
    try {
      fetched = await fetchApprovedWebPage(
        dto.url,
        (candidateUrl: URL) => this.webApprovals.isUrlApproved(orgId, candidateUrl),
        this.webFetchLimits(),
      );
    } catch (err) {
      const safeOutcome = err instanceof WebFetchError ? err.message : 'The web page could not be fetched.';
      await this.recordAudit(orgId, null, userId, 'web_ingest_blocked', safeOutcome, {
        url: this.safeUrlForAudit(dto.url),
      });
      throw new BadRequestException(safeOutcome);
    }

    const buffer = fetched.html;
    const contentHash = createHash('sha256').update(buffer).digest('hex');

    const existing = await this.prisma.knowledgeSource.findFirst({
      where: { orgId, contentHash },
    });
    if (existing) {
      await this.recordAudit(
        orgId,
        existing.id,
        userId,
        'duplicate_upload',
        'Re-ingested page matched an existing source; no new source was created.',
      );
      return { source: this.toSourceDto(existing), duplicate: true };
    }

    const ownerUserId = dto.ownerUserId ? await this.assertOwnerInOrg(orgId, dto.ownerUserId) : null;
    const accessRoleIds = await this.assertRolesInOrg(orgId, dto.accessRoleIds ?? []);
    const effectiveAt = this.parseOptionalDate(dto.effectiveAt);
    const expiresAt = this.parseOptionalDate(dto.expiresAt);
    const reviewDueAt = this.parseOptionalDate(dto.reviewDueAt);
    this.assertDateOrdering(effectiveAt, expiresAt);
    if (dto.category) {
      await this.collections.assertCategoryAssignable(orgId, dto.category);
    }

    const sourceDoc = await this.prisma.knowledgeSource.create({
      data: {
        orgId,
        title: dto.title?.trim() || fetched.finalUrl,
        description: dto.description?.trim() || null,
        status: 'processing',
        uploadedBy: userId,
        originalFilename: fetched.finalUrl,
        mimeType: WEB_PAGE_MIME_TYPE,
        sizeBytes: buffer.length,
        contentHash,
        fileData: Buffer.from(buffer),
        surfaces: dto.surfaces ?? [],
        processingError: null,
        version: 1,
        ownerUserId,
        category: dto.category ?? null,
        accessRoleIds,
        effectiveAt,
        expiresAt,
        reviewDueAt,
      },
    });

    await this.recordAudit(orgId, sourceDoc.id, userId, 'uploaded', 'Approved web page ingested; processing started.', {
      url: this.safeUrlForAudit(fetched.finalUrl),
    });

    await this.processSource(sourceDoc.id, userId);
    const refreshed = await this.prisma.knowledgeSource.findUniqueOrThrow({
      where: { id: sourceDoc.id },
    });
    return { source: this.toSourceDto(refreshed), duplicate: false };
  }

  private async extractChunksForMimeType(
    mimeType: string,
    raw: Buffer,
  ): Promise<ExtractedChunk[]> {
    if (mimeType === PDF_MIME_TYPE) {
      const { chunks } = await extractPdfChunks(raw, this.pdfExtractionLimits());
      return chunks;
    }
    if (mimeType === DOCX_MIME_TYPE) {
      const { chunks } = await extractDocxChunks(raw, this.docxExtractionLimits());
      return chunks;
    }
    if (mimeType === WEB_PAGE_MIME_TYPE) {
      return extractWebPageChunks(raw.toString('utf-8'), this.webExtractionMaxChars());
    }
    const text = raw.toString('utf-8');
    const isMarkdown = mimeType === 'text/markdown';
    return chunkText(text, isMarkdown);
  }

  private async processSource(sourceId: string, actorUserId?: string): Promise<void> {
    const sourceDoc = await this.prisma.knowledgeSource.findUnique({ where: { id: sourceId } });
    if (!sourceDoc) return;
    const actor = actorUserId ?? sourceDoc.uploadedBy;
    try {
      const raw = this.fileBufferFromSource(sourceDoc);
      const extracted = await this.extractChunksForMimeType(sourceDoc.mimeType, raw);

      if (extracted.length === 0) {
        const processingError = 'No extractable text content was found in this file.';
        await this.prisma.knowledgeSource.update({
          where: { id: sourceId },
          data: { status: 'failed', processingError },
        });
        await this.recordAudit(sourceDoc.orgId, sourceId, actor, 'processing_failed', processingError);
        return;
      }

      await this.prisma.knowledgeChunk.createMany({
        data: extracted.map((chunk, i) => ({
          orgId: sourceDoc.orgId,
          sourceId: sourceDoc.id,
          sourceVersion: sourceDoc.version,
          chunkIndex: i,
          text: chunk.text,
          charCount: chunk.text.length,
          section: chunk.section,
          page: chunk.page ?? null,
        })),
      });

      await this.prisma.knowledgeSource.update({
        where: { id: sourceId },
        data: { status: 'pending_review', processingError: null },
      });

      if (this.embeddings.isConfigured) {
        try {
          const pending = await this.prisma.knowledgeChunk.findMany({
            where: {
              orgId: sourceDoc.orgId,
              sourceId: sourceDoc.id,
              sourceVersion: sourceDoc.version,
            },
            select: { id: true, text: true },
          });
          await this.embedPendingChunks(sourceDoc.orgId, pending);
        } catch {
          this.logger.warn(
            `Embedding generation failed for knowledge source ${sourceId}; retrieval falls back to keyword-only for this version.`,
          );
        }
      }
    } catch (err) {
      const errorType = err instanceof Error ? err.name : 'UnknownError';
      this.logger.warn(`Processing failed for knowledge source ${sourceId} (${errorType}).`);
      const processingError =
        err instanceof DocumentExtractionError
          ? err.message
          : 'Processing failed while extracting text from this file. You can retry from the source detail view.';
      try {
        await this.prisma.knowledgeSource.update({
          where: { id: sourceId },
          data: { status: 'failed', processingError },
        });
      } catch {
        this.logger.error(`Could not persist failed status for knowledge source ${sourceId} — it may be stuck.`);
      }
      await this.recordAudit(sourceDoc.orgId, sourceId, actor, 'processing_failed', processingError);
    }
  }

  async list(
    orgId: string,
    filter: { status?: string; surface?: KbSurface; reviewOverdue?: boolean } = {},
  ): Promise<KnowledgeSourceDto[]> {
    const where: Prisma.KnowledgeSourceWhereInput = { orgId };
    if (filter.status) where.status = filter.status;
    if (filter.surface) where.surfaces = { has: filter.surface };
    if (filter.reviewOverdue) {
      where.reviewDueAt = { not: null, lte: new Date() };
    }
    const docs = await this.prisma.knowledgeSource.findMany({
      where,
      orderBy: { updatedAt: 'desc' },
    });
    return docs.map((d) => this.toSourceDto(d));
  }

  async getOne(orgId: string, id: string): Promise<KnowledgeSourceDto> {
    const doc = await this.findOwnedOrThrow(orgId, id);
    return this.toSourceDto(doc);
  }

  async listChunks(orgId: string, sourceId: string): Promise<KnowledgeChunkDto[]> {
    const source = await this.findOwnedOrThrow(orgId, sourceId);
    const docs = await this.prisma.knowledgeChunk.findMany({
      where: {
        orgId: source.orgId,
        sourceId: source.id,
        sourceVersion: source.version,
      },
      orderBy: { chunkIndex: 'asc' },
    });
    return docs.map((d) => this.toChunkDto(d));
  }

  async updateMetadata(
    orgId: string,
    userId: string,
    id: string,
    dto: UpdateKnowledgeSourceDto,
  ): Promise<KnowledgeSourceDto> {
    const data: Prisma.KnowledgeSourceUpdateInput = {};
    const changedFields: string[] = [];
    if (dto.title !== undefined) {
      data.title = dto.title.trim() || undefined;
      changedFields.push('title');
    }
    if (dto.description !== undefined) {
      data.description = dto.description?.trim() || null;
      changedFields.push('description');
    }
    if (dto.surfaces !== undefined) {
      data.surfaces = dto.surfaces;
      changedFields.push('surfaces');
    }
    if (dto.category !== undefined) {
      if (dto.category) {
        await this.collections.assertCategoryAssignable(orgId, dto.category);
      }
      data.category = dto.category;
      changedFields.push('category');
    }
    if (dto.ownerUserId !== undefined) {
      data.ownerUserId = dto.ownerUserId
        ? await this.assertOwnerInOrg(orgId, dto.ownerUserId)
        : null;
      changedFields.push('ownerUserId');
    }
    if (dto.accessRoleIds !== undefined) {
      data.accessRoleIds = await this.assertRolesInOrg(orgId, dto.accessRoleIds);
      changedFields.push('accessRoleIds');
    }
    if (dto.effectiveAt !== undefined) {
      data.effectiveAt = this.parseOptionalDate(dto.effectiveAt);
      changedFields.push('effectiveAt');
    }
    if (dto.expiresAt !== undefined) {
      data.expiresAt = this.parseOptionalDate(dto.expiresAt);
      changedFields.push('expiresAt');
    }
    if (dto.reviewDueAt !== undefined) {
      data.reviewDueAt = this.parseOptionalDate(dto.reviewDueAt);
      changedFields.push('reviewDueAt');
    }

    if (dto.effectiveAt !== undefined || dto.expiresAt !== undefined) {
      const existing = await this.findOwnedOrThrow(orgId, id);
      const nextEffective =
        dto.effectiveAt !== undefined ? this.parseOptionalDate(dto.effectiveAt) : existing.effectiveAt;
      const nextExpires =
        dto.expiresAt !== undefined ? this.parseOptionalDate(dto.expiresAt) : existing.expiresAt;
      this.assertDateOrdering(nextEffective, nextExpires);
    }

    const updated = await this.prisma.knowledgeSource.updateMany({
      where: { id, orgId },
      data,
    });
    if (updated.count === 0) throw new NotFoundException('Knowledge source not found');

    const doc = await this.findOwnedOrThrow(orgId, id);
    if (changedFields.length) {
      await this.recordAudit(orgId, doc.id, userId, 'metadata_updated', 'Metadata updated.', {
        fields: changedFields.join(','),
      });
    }
    return this.toSourceDto(doc);
  }

  async publish(orgId: string, userId: string, id: string): Promise<KnowledgeSourceDto> {
    const doc = await this.findOwnedOrThrow(orgId, id);
    if (doc.status !== 'pending_review') {
      throw new BadRequestException(
        `Only a source awaiting review can be published (current status: ${doc.status}).`,
      );
    }
    this.assertDateOrdering(doc.effectiveAt, doc.expiresAt);
    const updated = await this.prisma.knowledgeSource.update({
      where: { id: doc.id },
      data: {
        status: 'published',
        publishedBy: userId,
        publishedAt: new Date(),
      },
    });
    await this.recordAudit(orgId, doc.id, userId, 'published', 'Source published.');
    return this.toSourceDto(updated);
  }

  async archive(orgId: string, userId: string, id: string): Promise<KnowledgeSourceDto> {
    const doc = await this.findOwnedOrThrow(orgId, id);
    if (doc.status === 'archived') {
      throw new BadRequestException('This source is already archived.');
    }
    if (doc.status === 'processing') {
      throw new BadRequestException('Cannot archive a source that is still processing.');
    }
    const updated = await this.prisma.knowledgeSource.update({
      where: { id: doc.id },
      data: {
        status: 'archived',
        archivedBy: userId,
        archivedAt: new Date(),
      },
    });
    await this.recordAudit(orgId, doc.id, userId, 'archived', 'Source archived.');
    return this.toSourceDto(updated);
  }

  async supersede(
    orgId: string,
    userId: string,
    id: string,
    dto: SupersedeKnowledgeSourceDto,
  ): Promise<KnowledgeSourceDto> {
    if (id === dto.supersededBySourceId) {
      throw new BadRequestException('A source cannot supersede itself.');
    }
    const oldDoc = await this.findOwnedOrThrow(orgId, id);
    const newDoc = await this.findOwnedOrThrow(orgId, dto.supersededBySourceId);

    if (oldDoc.status !== 'published') {
      throw new BadRequestException(
        `Only a published source can be superseded (current status: ${oldDoc.status}).`,
      );
    }
    if (newDoc.status !== 'published') {
      throw new BadRequestException(
        'The replacement source must already be published before it can supersede another source.',
      );
    }

    const oldUpdated = await this.prisma.knowledgeSource.update({
      where: { id: oldDoc.id },
      data: {
        status: 'superseded',
        supersededBySourceId: newDoc.id,
        supersededBy: userId,
        supersededAt: new Date(),
      },
    });

    await this.prisma.knowledgeSource.update({
      where: { id: newDoc.id },
      data: { supersedesSourceId: oldDoc.id },
    });

    await this.recordAudit(orgId, oldDoc.id, userId, 'superseded', 'Source superseded by a replacement.', {
      supersededBySourceId: newDoc.id,
    });

    return this.toSourceDto(oldUpdated);
  }

  async getAuditLog(orgId: string, sourceId: string): Promise<KnowledgeAuditEventDto[]> {
    const source = await this.findOwnedOrThrow(orgId, sourceId);
    const docs = await this.prisma.knowledgeAuditEvent.findMany({
      where: { orgId: source.orgId, sourceId: source.id },
      orderBy: { createdAt: 'desc' },
    });
    return docs.map((d) => ({
      id: d.id,
      orgId: d.orgId,
      sourceId: d.sourceId ?? '',
      actorUserId: d.actorUserId,
      action: d.action as KnowledgeAuditEventDto['action'],
      outcome: d.outcome,
      metadata: d.metadata as KnowledgeAuditEventDto['metadata'],
      createdAt: d.createdAt.toISOString(),
    }));
  }

  async reprocess(orgId: string, userId: string, id: string): Promise<KnowledgeSourceDto> {
    const doc = await this.findOwnedOrThrow(orgId, id);
    if (doc.status !== 'failed') {
      throw new BadRequestException(
        `Only a failed source can be reprocessed (current status: ${doc.status}).`,
      );
    }
    await this.prisma.knowledgeChunk.deleteMany({
      where: { orgId: doc.orgId, sourceId: doc.id, sourceVersion: doc.version },
    });
    await this.prisma.knowledgeSource.update({
      where: { id: doc.id },
      data: { status: 'processing', processingError: null },
    });
    await this.processSource(doc.id, userId);
    const refreshed = await this.findOwnedOrThrow(orgId, id);
    await this.recordAudit(
      doc.orgId,
      doc.id,
      userId,
      'reprocessed',
      `Reprocessing finished with status "${refreshed.status}".`,
    );
    return this.toSourceDto(refreshed);
  }

  async reindexEmbeddings(orgId: string, userId: string, id: string): Promise<KnowledgeSourceDto> {
    const doc = await this.findOwnedOrThrow(orgId, id);
    if (!this.embeddings.isConfigured) {
      throw new BadRequestException('No embedding provider is configured for this environment.');
    }
    const pending = await this.prisma.knowledgeChunk.findMany({
      where: { orgId: doc.orgId, sourceId: doc.id, sourceVersion: doc.version },
      select: { id: true, text: true },
    });
    const embeddedCount = await this.embedPendingChunks(doc.orgId, pending);
    await this.recordAudit(
      doc.orgId,
      doc.id,
      userId,
      'embeddings_reindexed',
      `Embeddings regenerated for ${embeddedCount} of ${pending.length} chunk(s).`,
      { chunkCount: pending.length, embeddedCount },
    );
    return this.toSourceDto(doc);
  }

  async delete(
    orgId: string,
    userId: string,
    id: string,
    dto: DeleteKnowledgeSourceDto,
  ): Promise<KnowledgeSourceDto> {
    if (dto.confirm !== true) {
      throw new BadRequestException('Deletion requires explicit confirmation (confirm: true).');
    }
    const doc = await this.findOwnedOrThrow(orgId, id);
    if (!DELETABLE_STATUSES.includes(doc.status as (typeof DELETABLE_STATUSES)[number])) {
      throw new BadRequestException(
        `Only an archived, superseded, or failed source can be deleted (current status: ${doc.status}). Archive it first.`,
      );
    }

    const wasAlreadyDeleted = doc.status === 'deleted';
    const tombstone = await this.prisma.knowledgeSource.update({
      where: { id: doc.id },
      data: {
        status: 'deleted',
        deletedBy: userId,
        deletedAt: doc.deletedAt ?? new Date(),
      },
    });

    await this.prisma.knowledgeChunk.deleteMany({
      where: { orgId: doc.orgId, sourceId: doc.id },
    });

    await this.prisma.knowledgeSource.update({
      where: { id: doc.id },
      data: { fileData: null },
    });

    if (!wasAlreadyDeleted) {
      await this.recordAudit(
        doc.orgId,
        doc.id,
        userId,
        'deleted',
        'Source deleted: chunks, embeddings, and the underlying file were removed.',
      );
    }
    return this.toSourceDto({ ...tombstone, fileData: null });
  }

  private async findOwnedOrThrow(orgId: string, id: string): Promise<KnowledgeSource> {
    if (!isDbId(id)) throw new NotFoundException('Knowledge source not found');
    const doc = await this.prisma.knowledgeSource.findFirst({ where: { id, orgId } });
    if (!doc) throw new NotFoundException('Knowledge source not found');
    return doc;
  }

  private toSourceDto(d: KnowledgeSource): KnowledgeSourceDto {
    return {
      id: d.id,
      orgId: d.orgId,
      title: d.title,
      description: d.description,
      status: d.status as KnowledgeSourceDto['status'],
      uploadedBy: d.uploadedBy,
      originalFilename: d.originalFilename,
      mimeType: d.mimeType,
      sizeBytes: d.sizeBytes,
      contentHash: d.contentHash,
      surfaces: (d.surfaces ?? []) as KbSurface[],
      processingError: d.processingError,
      version: d.version,
      publishedBy: d.publishedBy,
      publishedAt: d.publishedAt?.toISOString() ?? null,
      archivedBy: d.archivedBy,
      archivedAt: d.archivedAt?.toISOString() ?? null,
      ownerUserId: d.ownerUserId,
      category: (d.category as KnowledgeSourceDto['category']) ?? null,
      accessRoleIds: d.accessRoleIds ?? [],
      effectiveAt: d.effectiveAt?.toISOString() ?? null,
      expiresAt: d.expiresAt?.toISOString() ?? null,
      reviewDueAt: d.reviewDueAt?.toISOString() ?? null,
      supersedesSourceId: d.supersedesSourceId,
      supersededBySourceId: d.supersededBySourceId,
      supersededBy: d.supersededBy,
      supersededAt: d.supersededAt?.toISOString() ?? null,
      deletedBy: d.deletedBy,
      deletedAt: d.deletedAt?.toISOString() ?? null,
      malwareScanStatus: (d.malwareScanStatus as KnowledgeSourceDto['malwareScanStatus']) ?? 'not_scanned',
      createdAt: d.createdAt.toISOString(),
      updatedAt: d.updatedAt.toISOString(),
    };
  }

  private toChunkDto(d: {
    id: string;
    orgId: string;
    sourceId: string;
    sourceVersion: number;
    chunkIndex: number;
    text: string;
    charCount: number;
    section: string | null;
    page: number | null;
    createdAt: Date;
  }): KnowledgeChunkDto {
    return {
      id: d.id,
      orgId: d.orgId,
      sourceId: d.sourceId,
      sourceVersion: d.sourceVersion,
      chunkIndex: d.chunkIndex,
      text: d.text,
      charCount: d.charCount,
      section: d.section,
      page: d.page,
      createdAt: d.createdAt.toISOString(),
    };
  }
}