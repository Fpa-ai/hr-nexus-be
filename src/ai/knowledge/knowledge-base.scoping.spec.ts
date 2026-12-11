import { ConfigService } from '@nestjs/config';
import { Model, Types } from 'mongoose';
import { OrgService } from '../../org/org.service';
import { KnowledgeChunkDocument } from '../../schemas/knowledge-chunk.schema';
import { KnowledgeCollectionDocument } from '../../schemas/knowledge-collection.schema';
import { KnowledgeSourceDocument } from '../../schemas/knowledge-source.schema';
import type { EmbeddingProvider } from '../embedding/embedding-provider';
import { KnowledgeBaseService } from './knowledge-base.service';

/**
 * Collection scoping against an in-memory store whose `find` actually APPLIES the filters the
 * service builds (org, status, surface, category $in, sourceId $in). Unlike the mock-based tests
 * in knowledge-base.service.spec.ts, these prove real narrowing: which articles come back.
 */

const ORG_1 = new Types.ObjectId();
const ORG_2 = new Types.ObjectId();

const COL_A = { _id: new Types.ObjectId(), orgId: ORG_1, key: 'hr_people', status: 'active' };
const COL_B = { _id: new Types.ObjectId(), orgId: ORG_1, key: 'it_security', status: 'active' };
const COL_ARCHIVED = { _id: new Types.ObjectId(), orgId: ORG_1, key: 'finance', status: 'archived' };
const COL_ORG2 = { _id: new Types.ObjectId(), orgId: ORG_2, key: 'hr_people', status: 'active' };

type Source = {
  _id: Types.ObjectId;
  orgId: Types.ObjectId;
  title: string;
  version: number;
  category: string | null;
  status: string;
  surfaces: string[];
};

function source(title: string, orgId: Types.ObjectId, category: string | null, status = 'published'): Source {
  return { _id: new Types.ObjectId(), orgId, title, version: 1, category, status, surfaces: ['topics', 'describe'] };
}

const HR_ARTICLE = source('HR handbook', ORG_1, 'hr_people');
const SEC_ARTICLE = source('Security policy', ORG_1, 'it_security');
const FIN_ARTICLE = source('Finance policy', ORG_1, 'finance');
const DRAFT_HR_ARTICLE = source('Unpublished HR draft', ORG_1, 'hr_people', 'draft');
const ORG2_ARTICLE = source('Other org HR handbook', ORG_2, 'hr_people');

const SOURCES = [HR_ARTICLE, SEC_ARTICLE, FIN_ARTICLE, DRAFT_HR_ARTICLE, ORG2_ARTICLE];
const COLLECTIONS = [COL_A, COL_B, COL_ARCHIVED, COL_ORG2];
const CHUNKS = SOURCES.map((s) => ({
  _id: new Types.ObjectId(),
  orgId: s.orgId,
  sourceId: s._id,
  sourceVersion: 1,
  section: null,
  text: `Evidence from ${s.title}`,
}));

const same = (a: unknown, b: unknown) => String(a) === String(b);

function lean<T>(rows: T[]) {
  const chain = {
    select: () => chain,
    sort: () => chain,
    limit: () => chain,
    lean: async () => rows,
  };
  return chain;
}

function makeKb(): KnowledgeBaseService {
  const collections = {
    find: (f: { _id: { $in: Types.ObjectId[] }; orgId: Types.ObjectId }) =>
      lean(
        COLLECTIONS.filter(
          (c) =>
            f._id.$in.some((id) => same(id, c._id)) &&
            same(c.orgId, f.orgId),
        ),
      ),
  };
  const sources = {
    find: (f: {
      orgId: Types.ObjectId;
      status: string;
      surfaces: string;
      category?: { $in: string[] };
    }) =>
      lean(
        SOURCES.filter(
          (s) =>
            same(s.orgId, f.orgId) &&
            s.status === f.status &&
            s.surfaces.includes(f.surfaces) &&
            (!f.category || (s.category !== null && f.category.$in.includes(s.category))),
        ),
      ),
  };
  const chunks = {
    find: (f: { orgId: Types.ObjectId; sourceId: { $in: Types.ObjectId[] } }) =>
      lean(
        CHUNKS.filter(
          (c) => same(c.orgId, f.orgId) && f.sourceId.$in.some((id) => same(id, c.sourceId)),
        ),
      ),
  };
  return new KnowledgeBaseService(
    { get: jest.fn() } as unknown as OrgService,
    sources as unknown as Model<KnowledgeSourceDocument>,
    chunks as unknown as Model<KnowledgeChunkDocument>,
    { isConfigured: false, modelName: 'none', embed: jest.fn().mockResolvedValue([]) } as EmbeddingProvider,
    { get: jest.fn() } as unknown as ConfigService,
    collections as unknown as Model<KnowledgeCollectionDocument>,
  );
}

async function citedTitles(orgId: Types.ObjectId, collectionIds?: Types.ObjectId[]): Promise<string[]> {
  const citations = await makeKb().getAssistantCitations({
    query: 'evidence',
    orgId: orgId.toString(),
    surface: 'topics',
    collectionIds: collectionIds?.map((id) => id.toString()),
  });
  return citations
    .filter((c) => c.kind === 'uploaded_document')
    .map((c) => c.sourceTitle as string)
    .sort();
}

describe('KnowledgeBaseService — collection scoping (real filtering)', () => {
  it('selecting collection A cites only collection A articles, excluding collection B', async () => {
    expect(await citedTitles(ORG_1, [COL_A._id])).toEqual(['HR handbook']);
    expect(await citedTitles(ORG_1, [COL_B._id])).toEqual(['Security policy']);
  });

  it('selecting several collections cites the union of exactly those collections', async () => {
    expect(await citedTitles(ORG_1, [COL_A._id, COL_B._id])).toEqual([
      'HR handbook',
      'Security policy',
    ]);
  });

  it('never cites unpublished articles, even inside the selected collection', async () => {
    expect(await citedTitles(ORG_1, [COL_A._id])).not.toContain('Unpublished HR draft');
  });

  it("a cross-org collection id cannot retrieve another org's articles (fails closed)", async () => {
    // Org 2 sends org 1's collection id: it resolves to nothing for org 2, so NOTHING is cited
    // (not org 1's HR handbook, and not a silent fallback to org 2's unscoped articles).
    expect(await citedTitles(ORG_2, [COL_A._id])).toEqual([]);
    // And org 1 sending org 2's collection id gets nothing either.
    expect(await citedTitles(ORG_1, [COL_ORG2._id])).toEqual([]);
  });

  it("a collection selection only ever returns that org's own articles", async () => {
    expect(await citedTitles(ORG_2, [COL_ORG2._id])).toEqual(['Other org HR handbook']);
  });

  it('unscoped (no ids) retrieves across all published collections of the org, and only that org', async () => {
    const titles = await citedTitles(ORG_1);
    expect(titles).toEqual(['Finance policy', 'HR handbook', 'Security policy']);
    expect(titles).not.toContain('Other org HR handbook');
    expect(await citedTitles(ORG_1, [])).toEqual(titles); // empty array == unscoped
  });

  it('an archived collection keeps scoping to its own sources (archiving never removes sources)', async () => {
    expect(await citedTitles(ORG_1, [COL_ARCHIVED._id])).toEqual(['Finance policy']);
  });

  it('malformed / unknown ids fail closed instead of widening to unscoped', async () => {
    const citations = await makeKb().getAssistantCitations({
      query: 'evidence',
      orgId: ORG_1.toString(),
      surface: 'topics',
      collectionIds: ['not-an-object-id', new Types.ObjectId().toString()],
    });
    expect(citations.filter((c) => c.kind === 'uploaded_document')).toEqual([]);
  });
});
