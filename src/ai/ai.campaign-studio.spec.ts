import { UnprocessableEntityException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { AiService } from './ai.service';
import type { KnowledgeBaseService } from './knowledge/knowledge-base.service';

function makeService(opts: { key?: string | null; blockedTopics?: string[] } = {}) {
  const kb = {
    getOrgGuardrails: jest.fn().mockResolvedValue({
      aiSystemPrompt: null,
      blockedTopics: opts.blockedTopics ?? [],
      piiRedactionEnabled: false,
    }),
    buildCampaignContext: jest.fn().mockResolvedValue('## Knowledge base\nKB-CONTEXT'),
  };
  const config = {
    get: jest.fn((key: string, fallback?: unknown) => {
      if (key === 'OPENAI_API_KEY') return opts.key === undefined ? 'fake-key' : opts.key;
      return fallback;
    }),
  };
  const service = new AiService(
    config as unknown as ConfigService,
    kb as unknown as KnowledgeBaseService,
  );
  return { service, kb };
}

function mockOpenAi(content: string | object, ok = true) {
  return jest.spyOn(global, 'fetch').mockResolvedValue({
    ok,
    status: ok ? 200 : 500,
    json: () =>
      Promise.resolve({
        choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) } }],
      }),
  } as Response);
}

function sentBody(spy: jest.SpyInstance<Promise<Response>, [RequestInfo | URL, RequestInit?]>) {
  return JSON.parse(spy.mock.calls[0][1]?.body as string) as {
    model: string;
    response_format: unknown;
    messages: { role: string; content: string }[];
  };
}

const ORG = 'org-1';
const ROLE = 'role-1';

afterEach(() => jest.restoreAllMocks());

describe('AiService Master Prompt — no API key (built-in assistant)', () => {
  it('works without a key: no provider call, result flagged heuristic', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch');
    const { service } = makeService({ key: null });

    const mp = await service.draftMasterPrompt(
      { description: 'Understand why engagement dropped in our engineering department', sessionType: 'survey' },
      ORG,
      ROLE,
    );
    expect(mp.source).toBe('heuristic');
    expect(mp.masterPrompt).toContain('Objective:');
    expect(mp.masterPrompt).toContain('Main topics to investigate');
    expect(mp.suggestedStepTitle).toBe('Employee Satisfaction Pulse');

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('falls back to the built-in assistant when the provider fails', async () => {
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('network down'));
    const { service } = makeService();
    const out = await service.draftMasterPrompt({ description: 'improve onboarding for new hires' }, ORG, ROLE);
    expect(out.source).toBe('heuristic');
    expect(out.masterPrompt).toMatch(/onboarding/i);
  });
});

describe('AiService.draftMasterPrompt', () => {
  it('sends the description plus org context and returns the structured brief', async () => {
    const spy = mockOpenAi({
      masterPrompt: 'Objective: understand the drop in engineering engagement.',
      suggestedStepTitle: 'Engineering Engagement Pulse',
    });
    const { service, kb } = makeService();

    const out = await service.draftMasterPrompt(
      { description: 'why did engineering satisfaction fall?', title: 'Pulse' },
      ORG,
      ROLE,
    );

    expect(out.masterPrompt).toContain('engineering engagement');
    expect(out.suggestedStepTitle).toBe('Engineering Engagement Pulse');
    expect(out.source).toBe('openai');
    const body = sentBody(spy);
    expect(body.response_format).toEqual({ type: 'json_object' });
    expect(body.messages[0].content).toContain('KB-CONTEXT');
    expect(body.messages[1].content).toContain('why did engineering satisfaction fall?');
    expect(kb.getOrgGuardrails).toHaveBeenCalledWith(ORG);
    expect(kb.buildCampaignContext).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG, roleId: ROLE }));
  });

  it('includes the current brief and instruction when refining', async () => {
    const spy = mockOpenAi({ masterPrompt: 'Objective: a refined, longer master prompt here.' });
    const { service } = makeService();
    await service.draftMasterPrompt(
      { description: 'd', currentPrompt: 'OLD BRIEF', instruction: 'focus on managers' },
      ORG,
      ROLE,
    );
    const user = sentBody(spy).messages[1].content;
    expect(user).toContain('OLD BRIEF');
    expect(user).toContain('focus on managers');
  });

  it('rejects a blocked topic before calling the provider', async () => {
    const spy = mockOpenAi({ masterPrompt: 'never used, long enough text' });
    const { service } = makeService({ blockedTopics: ['salary'] });
    await expect(
      service.draftMasterPrompt({ description: 'why are salary bands unfair' }, ORG, ROLE),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(spy).not.toHaveBeenCalled();
  });

  it.each([
    ['non-JSON', 'I am sorry'],
    ['a too-short brief', { masterPrompt: 'hi' }],
    ['a brief with a blocked topic', { masterPrompt: 'Objective: discuss salary levels thoroughly.' }],
  ])('falls back to the built-in assistant when the model returns %s', async (_n, content) => {
    mockOpenAi(content);
    const { service } = makeService({ blockedTopics: ['salary'] });
    const out = await service.draftMasterPrompt({ description: 'engagement' }, ORG, ROLE);
    expect(out.source).toBe('heuristic');
    expect(out.masterPrompt).not.toMatch(/salary/i);
  });

  it('falls back on a provider HTTP error', async () => {
    mockOpenAi({}, false);
    const { service } = makeService();
    expect((await service.draftMasterPrompt({ description: 'x' }, ORG, ROLE)).source).toBe('heuristic');
  });
});

describe('AiService.draftMasterPrompt step title', () => {
  it('leaves the title null (not a template) when the model gives none', async () => {
    mockOpenAi({ masterPrompt: 'Objective: understand the drop in engineering engagement.' });
    const { service } = makeService();
    const out = await service.draftMasterPrompt({ description: 'engagement drop' }, ORG, ROLE);
    expect(out.source).toBe('openai');
    expect(out.suggestedStepTitle).toBeNull();
  });

  it('asks the model to analyse the request and name the first session', async () => {
    const spy = mockOpenAi({ masterPrompt: 'Objective: understand the drop in engineering engagement.' });
    const { service } = makeService();
    await service.draftMasterPrompt({ description: 'd' }, ORG, ROLE);
    const system = sentBody(spy).messages[0].content;
    expect(system).toContain('suggestedStepTitle');
    expect(system).toMatch(/Do not borrow themes from other domains/);
  });
});

describe('AiService.draftStepName', () => {
  it('sends the Master Prompt and returns the model name', async () => {
    const spy = mockOpenAi({ name: '"Mobile App Experience Review."' });
    const { service, kb } = makeService();
    const out = await service.draftStepName(
      { masterPrompt: 'Objective: why customers dislike the app', previousName: 'Old name' },
      ORG,
      ROLE,
    );
    expect(out).toEqual({ name: 'Mobile App Experience Review', source: 'openai' });
    const user = sentBody(spy).messages[1].content;
    expect(user).toContain('why customers dislike the app');
    expect(user).toContain('Old name');
    expect(kb.buildCampaignContext).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG, roleId: ROLE }));
  });

  it('works without a key, flagged heuristic, and without calling a provider', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch');
    const { service } = makeService({ key: null });
    const out = await service.draftStepName({ description: 'Evaluate the onboarding of new hires' }, ORG, ROLE);
    expect(out).toEqual({ name: 'New Hire Onboarding Experience', source: 'heuristic' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects a blocked topic before calling the provider', async () => {
    const spy = mockOpenAi({ name: 'Never Used' });
    const { service } = makeService({ blockedTopics: ['salary'] });
    await expect(service.draftStepName({ masterPrompt: 'why are salary bands unfair' }, ORG, ROLE)).rejects.toBeInstanceOf(
      UnprocessableEntityException,
    );
    expect(spy).not.toHaveBeenCalled();
  });

  it.each([
    ['non-JSON', 'sorry'],
    ['an explanation instead of a name', { name: 'Here is a long explanation of what the first session should investigate in detail' }],
    ['a blocked word', { name: 'Salary Review' }],
  ])('falls back when the model returns %s', async (_n, content) => {
    mockOpenAi(content);
    const { service } = makeService({ blockedTopics: ['salary'] });
    const out = await service.draftStepName({ description: 'engagement in engineering' }, ORG, ROLE);
    expect(out.source).toBe('heuristic');
  });
});
