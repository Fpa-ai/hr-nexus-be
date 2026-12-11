import { ConfigService } from '@nestjs/config';
import { Model } from 'mongoose';
import { AiService } from './ai.service';
import { KnowledgeBaseService } from './knowledge/knowledge-base.service';
import type { EmbeddingProvider } from './embedding/embedding-provider';
import { KnowledgeChunkDocument } from '../schemas/knowledge-chunk.schema';
import { KnowledgeCollectionDocument } from '../schemas/knowledge-collection.schema';
import { KnowledgeSourceDocument } from '../schemas/knowledge-source.schema';
import { OrgService } from '../org/org.service';
import {
  findBlockedMention,
  MAX_BLOCKED_TOPICS,
  MAX_BLOCKED_TOPIC_LENGTH,
  mergeBlockedTopics,
  normalizeBlockedTopics,
} from './topic-guardrail';

/**
 * Session-level blockedTopics guardrail: the 1:1 facilitator, topic generation and the Describe
 * coach must never ask about / introduce a blocked subject, whatever the model or the session's
 * own topics try to do.
 */

function emptyModel<T>(): Model<T> {
  const query = {
    select: jest.fn().mockReturnThis(),
    sort: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    lean: jest.fn().mockResolvedValue([]),
  };
  return { find: jest.fn().mockReturnValue(query) } as unknown as Model<T>;
}

function makeService(opts: { openAi?: boolean; orgBlocked?: string[] } = {}): AiService {
  const org = {
    get: jest.fn().mockResolvedValue({ aiSystemPrompt: null, blockedTopics: opts.orgBlocked ?? [] }),
  } as unknown as OrgService;
  const config = {
    get: jest.fn((k: string) => (opts.openAi && k === 'OPENAI_API_KEY' ? 'fake-key' : undefined)),
  } as unknown as ConfigService;
  const embeddings: EmbeddingProvider = {
    isConfigured: false,
    modelName: 'none',
    embed: jest.fn().mockResolvedValue([]),
  };
  return new AiService(
    config,
    new KnowledgeBaseService(
      org,
      emptyModel<KnowledgeSourceDocument>(),
      emptyModel<KnowledgeChunkDocument>(),
      embeddings,
      config,
      emptyModel<KnowledgeCollectionDocument>(),
    ),
  );
}

function mockOpenAi(content: unknown) {
  return jest.spyOn(global, 'fetch').mockResolvedValue({
    ok: true,
    json: async () => ({ choices: [{ message: { content: JSON.stringify(content) } }] }),
  } as Response);
}

/** Everything sent to OpenAI in the first call, as one string. */
function sentPrompt(spy: jest.SpiedFunction<typeof fetch>): string {
  const body = JSON.parse((spy.mock.calls[0][1] as { body: string }).body) as {
    messages: { content: string }[];
  };
  return body.messages.map((m) => m.content).join('\n');
}

const topics = [
  { id: 't0', title: 'Workload', order: 1 },
  { id: 't1', title: 'Growth', order: 2 },
  { id: 't2', title: 'Team', order: 3 },
];

function ctx(overrides: Record<string, unknown> = {}) {
  return {
    title: '1:1',
    goalPrompt: null,
    tone: 'supportive',
    topics,
    currentTopicIndex: 0,
    messages: [{ role: 'user' as const, content: 'Workload is heavy lately', topicId: 't0' }],
    orgId: 'org1',
    blockedTopics: ['compensation', 'union'],
    ...overrides,
  };
}

afterEach(() => jest.restoreAllMocks());

describe('topic-guardrail helpers', () => {
  it('normalizes: trims, collapses spaces, dedupes case-insensitively, drops blanks, caps', () => {
    expect(normalizeBlockedTopics(['  Pay   rise ', 'pay rise', '', '   ', 'Union', 42 as never])).toEqual([
      'Pay rise',
      'Union',
    ]);
    expect(normalizeBlockedTopics(undefined)).toEqual([]);
    expect(normalizeBlockedTopics(Array.from({ length: 50 }, (_, i) => `t${i}`))).toHaveLength(
      MAX_BLOCKED_TOPICS,
    );
    expect(normalizeBlockedTopics(['x'.repeat(500)])[0]).toHaveLength(MAX_BLOCKED_TOPIC_LENGTH);
  });

  it('matches punctuation/case-insensitively and never matches unrelated text', () => {
    expect(findBlockedMention('What about your Pay-Rise?', ['pay rise'])).toBe('pay rise');
    expect(findBlockedMention('Tell me about COMPENSATION.', ['compensation'])).toBe('compensation');
    expect(findBlockedMention('How is the workload?', ['compensation'])).toBeNull();
    expect(findBlockedMention('anything', [])).toBeNull();
  });

  it('merges lists without duplicates', () => {
    expect(mergeBlockedTopics(['salary'], ['Salary', 'union'])).toEqual(['salary', 'union']);
  });
});

describe('1:1 facilitator — session blockedTopics (model path)', () => {
  it('puts the blocked-topics guardrail into the facilitator prompt', async () => {
    const spy = mockOpenAi({
      assistantMessage: 'Can you share an example of the workload?',
      currentTopicIndex: 0,
      topicComplete: false,
      agendaComplete: false,
      topicSummary: null,
    });
    await makeService({ openAi: true }).employeeDiscussionTurn(ctx());

    const prompt = sentPrompt(spy);
    expect(prompt).toMatch(/Blocked topics/);
    expect(prompt).toMatch(/HIGHEST PRIORITY/);
    expect(prompt).toContain('compensation');
    expect(prompt).toContain('union');
  });

  it('merges org-level and session-level blocked topics', async () => {
    const spy = mockOpenAi({
      assistantMessage: 'Tell me more about the workload.',
      currentTopicIndex: 0,
      topicComplete: false,
      agendaComplete: false,
      topicSummary: null,
    });
    await makeService({ openAi: true, orgBlocked: ['layoffs'] }).employeeDiscussionTurn(ctx());
    const prompt = sentPrompt(spy);
    expect(prompt).toContain('layoffs');
    expect(prompt).toContain('compensation');
  });

  it('never reveals later topics or blocked-named topic titles to the model', async () => {
    const spy = mockOpenAi({
      assistantMessage: 'More on workload?',
      currentTopicIndex: 0,
      topicComplete: false,
      agendaComplete: false,
      topicSummary: null,
    });
    await makeService({ openAi: true }).employeeDiscussionTurn(
      ctx({
        topics: [
          { id: 't0', title: 'Workload', order: 1 },
          { id: 't1', title: 'Compensation and bonuses', order: 2 },
          { id: 't2', title: 'Team', order: 3 },
        ],
      }),
    );
    const prompt = sentPrompt(spy);
    expect(prompt).not.toMatch(/Compensation and bonuses/);
    expect(prompt).toContain('"nextTopicTitle":"Team"'); // skips the blocked next topic
  });

  it.each([
    ['assistantMessage asks about a blocked topic', { assistantMessage: 'How do you feel about your compensation?' }],
    ['assistantMessage introduces a union angle', { assistantMessage: 'Have you thought about joining a Union?' }],
    ['topicSummary records a blocked topic', { assistantMessage: 'Thanks, noted.', topicComplete: true, topicSummary: 'They discussed compensation.' }],
  ])('rewrites a model reply that leaks a blocked topic: %s', async (_name, override) => {
    mockOpenAi({
      currentTopicIndex: 0,
      topicComplete: false,
      agendaComplete: false,
      topicSummary: null,
      ...override,
    });
    const result = await makeService({ openAi: true }).employeeDiscussionTurn(ctx());

    // Safe, grounded in the current ALLOWED topic; nothing blocked reaches the employee.
    expect(findBlockedMention(result.assistantMessage, ['compensation', 'union'])).toBeNull();
    expect(result.topicSummary ?? '').not.toMatch(/compensation/i);
    expect(result.currentTopicIndex).toBe(0);
    expect(result.assistantMessage).toMatch(/Workload/);
  });
});

describe('1:1 facilitator — session blockedTopics (deterministic paths)', () => {
  it('pivots back to the current topic when the employee raises a blocked subject, without echoing it or advancing', async () => {
    const result = await makeService().employeeDiscussionTurn(
      ctx({
        messages: [
          { role: 'user', content: 'Honestly my compensation is the real problem and I want a union', topicId: 't0' },
        ],
      }),
    );
    expect(result.currentTopicIndex).toBe(0);
    expect(result.topicComplete).toBe(false);
    expect(result.agendaComplete).toBe(false);
    expect(result.topicSummary).toBeNull();
    expect(result.assistantMessage).toMatch(/"Workload"/);
    expect(findBlockedMention(result.assistantMessage, ['compensation', 'union'])).toBeNull();
  });

  it('never sends a message that mentions a blocked topic to the model', async () => {
    const spy = mockOpenAi({ assistantMessage: 'unused' });
    await makeService({ openAi: true }).employeeDiscussionTurn(
      ctx({
        messages: [{ role: 'user', content: 'Let us talk about compensation', topicId: 't0' }],
      }),
    );
    expect(spy).not.toHaveBeenCalled();
  });

  it('blocked-mention replies never count toward coverage or appear in takeaways', async () => {
    const result = await makeService().employeeDiscussionTurn(
      ctx({
        messages: [
          { role: 'user', content: 'My compensation is far too low for this role', topicId: 't0' },
          { role: 'assistant', content: 'Let us keep to workload', topicId: 't0' },
          { role: 'user', content: 'Workload is heavy because of constant deadlines', topicId: 't0' },
        ],
      }),
    );
    // Only ONE valid reply so far: still needs follow-up, and no blocked text anywhere.
    expect(result.topicComplete).toBe(false);
    expect(findBlockedMention(result.assistantMessage, ['compensation'])).toBeNull();
  });

  it('a covered topic transitions past a session topic whose title is itself blocked', async () => {
    const result = await makeService().employeeDiscussionTurn(
      ctx({
        topics: [
          { id: 't0', title: 'Workload', order: 1 },
          { id: 't1', title: 'Compensation review', order: 2 },
        ],
        messages: [
          { role: 'user', content: 'Deadlines keep shifting without any warning', topicId: 't0' },
          { role: 'assistant', content: 'example?', topicId: 't0' },
          { role: 'user', content: 'Last sprint we lost two weekends to rework', topicId: 't0' },
        ],
      }),
    );
    expect(result.topicComplete).toBe(true);
    expect(findBlockedMention(result.assistantMessage, ['compensation'])).toBeNull();
    expect(result.assistantMessage).toMatch(/your overall experience/);
  });
});

describe('topic suggestions & Describe coach — session blockedTopics', () => {
  it('drops generated topics that mention a session blocked topic (heuristic path)', async () => {
    const result = await makeService().generateTopics({
      goalPrompt: 'Understand engagement and compensation satisfaction on the team',
      type: 'one_on_one',
      blockedTopics: ['compensation'],
    });
    expect(result.topics.length).toBeGreaterThan(0);
    for (const t of result.topics) {
      expect(findBlockedMention(t.title, ['compensation'])).toBeNull();
    }
  });

  it('filters blocked topics returned by the model and includes the guardrail in the prompt', async () => {
    const spy = mockOpenAi(['Team workload', 'Compensation fairness', 'Career growth', 'Manager support', 'Tools']);
    const result = await makeService({ openAi: true }).generateTopics({
      goalPrompt: 'Improve team health',
      type: 'one_on_one',
      blockedTopics: ['compensation'],
    });
    expect(sentPrompt(spy)).toContain('compensation');
    expect(result.topics.map((t) => t.title).join('|')).not.toMatch(/compensation/i);
  });

  it('never sends a goal that names a blocked topic to the model', async () => {
    const spy = mockOpenAi(['x']);
    await makeService({ openAi: true }).generateTopics({
      goalPrompt: 'Review compensation fairness',
      type: 'one_on_one',
      blockedTopics: ['compensation'],
    });
    expect(spy).not.toHaveBeenCalled();
  });

  it('Describe coach discards a reply that mentions a session blocked topic', async () => {
    mockOpenAi({
      assistantMessage: 'Shall we cover compensation too?',
      draft: { title: null, goalPrompt: null, tone: null, teamSize: null },
      readyToGenerate: false,
      suggestions: [],
    });
    const result = await makeService({ openAi: true }).chatDescribeTurn({
      type: 'one_on_one',
      messages: [{ role: 'user', content: 'I want to run a team check-in' }],
      blockedTopics: ['compensation'],
    });
    expect(findBlockedMention(result.assistantMessage, ['compensation'])).toBeNull();
  });
});
