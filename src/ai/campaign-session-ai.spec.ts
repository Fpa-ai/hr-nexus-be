import { MASTER_PROMPT_MAX, buildMasterPromptSystem, buildMasterPromptUser, cleanStepName, parseMasterPrompt, parseStepName } from './campaign-session-ai';

describe('parseMasterPrompt', () => {
  it('returns the trimmed brief', () => {
    expect(
      parseMasterPrompt(JSON.stringify({ masterPrompt: '  Objective: understand attrition drivers.  ' })),
    ).toBe('Objective: understand attrition drivers.');
  });

  it('strips markdown fences the model sometimes adds', () => {
    const raw = '```json\n' + JSON.stringify({ masterPrompt: 'Objective: understand attrition drivers.' }) + '\n```';
    expect(parseMasterPrompt(raw)).toBe('Objective: understand attrition drivers.');
  });

  it('never exceeds the 4000-character DTO limit, cutting at a line break', () => {
    const line = 'x'.repeat(99) + '\n';
    const out = parseMasterPrompt(JSON.stringify({ masterPrompt: line.repeat(80) }))!;
    expect(out.length).toBeLessThanOrEqual(MASTER_PROMPT_MAX);
    expect(out.endsWith('x')).toBe(true);
  });

  it.each(['', 'nope', '{"masterPrompt":"short"}', '{"masterPrompt":42}', '[]'])(
    'rejects %j',
    (raw) => expect(parseMasterPrompt(raw)).toBeNull(),
  );
});

describe('prompt builders', () => {
  it('asks for the structured sections and includes org context', () => {
    const system = buildMasterPromptSystem('## Org guardrails\nno salary talk');
    for (const h of ['Objective', 'Research goals', 'Target audience', 'Main topics to investigate', 'Key questions to explore', 'Desired insights', 'Context and constraints']) {
      expect(system).toContain(h);
    }
    expect(system).toContain('no salary talk');
  });

  it('sends the description, context and any refinement to the model', () => {
    const user = JSON.parse(
      buildMasterPromptUser({ description: 'goal', title: 'T', currentPrompt: 'OLD', instruction: 'more on growth' }),
    ) as Record<string, unknown>;
    expect(user).toMatchObject({ description: 'goal', campaignTitle: 'T', currentMasterPrompt: 'OLD', instruction: 'more on growth' });
  });
});

describe('step names', () => {
  it('cleans quotes, trailing punctuation and extra lines', () => {
    expect(cleanStepName('  "Employee Retention Insights."\nBecause…')).toBe('Employee Retention Insights');
  });
  it.each([42, '', 'ab', 'x'.repeat(90), 'one two three four five six seven eight nine ten eleven'])('rejects %j', (v) =>
    expect(cleanStepName(v)).toBeNull(),
  );
  it('parses the JSON answer', () => {
    expect(parseStepName('{"name":"Product Feature Discovery"}')).toBe('Product Feature Discovery');
    expect(parseStepName('nope')).toBeNull();
  });
});
