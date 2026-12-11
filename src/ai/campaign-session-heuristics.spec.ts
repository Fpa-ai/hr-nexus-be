import { heuristicMasterPrompt, suggestStepTitle } from './campaign-session-heuristics';

const INPUTS = {
  satisfaction:
    'I want to understand why employee satisfaction has decreased in our engineering department and identify the major reasons behind declining engagement.',
  onboarding:
    'I want to evaluate the onboarding experience of newly hired employees and understand whether our training process prepares them effectively for their roles.',
  customer:
    'I want to understand why customers are dissatisfied with our mobile application and identify the most important improvements.',
  leadership:
    'I want to evaluate how effectively managers communicate with their teams, provide feedback, and support employee growth.',
  burnout: 'I want to understand burnout and excessive workload among our support staff.',
  training: 'Evaluate whether our technical training programme actually improves engineers’ skills on the job.',
  product: 'We need to decide which product features to build next for our scheduling tool.',
  retention: 'I want to improve employee retention and understand why people are leaving.',
} as const;

const STEP_NAMES: Record<keyof typeof INPUTS, string> = {
  satisfaction: 'Employee Satisfaction Pulse',
  onboarding: 'New Hire Onboarding Experience',
  customer: 'Mobile App Experience Review',
  leadership: 'Manager Communication & Feedback',
  burnout: 'Employee Workload & Wellbeing',
  training: 'Technical Training Effectiveness',
  product: 'Product Feature Discovery',
  retention: 'Employee Retention Insights',
};

const section = (mp: string, heading: string) =>
  mp.split(`${heading}:`)[1]?.split(/\n\n/)[0] ?? '';

describe('heuristicMasterPrompt', () => {
  it('structures the description into the standard sections', () => {
    const { masterPrompt } = heuristicMasterPrompt({ description: INPUTS.satisfaction }, []);
    for (const h of ['Objective:', 'Research goals:', 'Target audience:', 'Main topics to investigate:', 'Key questions to explore:', 'Desired insights:', 'Context and constraints:']) {
      expect(masterPrompt).toContain(h);
    }
    expect(masterPrompt).toContain('engineering department');
    expect(masterPrompt).toContain('Engineering employees');
    expect(masterPrompt.length).toBeLessThanOrEqual(4000);
  });

  it.each(Object.keys(INPUTS) as (keyof typeof INPUTS)[])('%s gets its own content and Step 1 name', (key) => {
    const out = heuristicMasterPrompt({ description: INPUTS[key] }, []);
    expect(out.suggestedStepTitle).toBe(STEP_NAMES[key]);
  });

  it('different objectives produce different goals, topics, questions and names', () => {
    const outs = (Object.keys(INPUTS) as (keyof typeof INPUTS)[]).map((k) =>
      heuristicMasterPrompt({ description: INPUTS[k] }, []),
    );
    for (const heading of ['Research goals', 'Main topics to investigate', 'Key questions to explore']) {
      expect(new Set(outs.map((o) => section(o.masterPrompt, heading))).size).toBe(outs.length);
    }
    expect(new Set(outs.map((o) => o.suggestedStepTitle)).size).toBe(outs.length);
  });

  it('does not borrow themes from unrelated domains', () => {
    const { masterPrompt } = heuristicMasterPrompt({ description: INPUTS.customer }, []);
    expect(masterPrompt).toContain('Usability and navigation');
    expect(masterPrompt).not.toMatch(/career|manager|recognition/i);
  });

  it('covers the aspects a reader would expect for each example', () => {
    const mp = (k: keyof typeof INPUTS) => heuristicMasterPrompt({ description: INPUTS[k] }, []).masterPrompt;
    expect(mp('satisfaction')).toMatch(/recognition/i);
    expect(mp('onboarding')).toMatch(/onboarding-buddy|buddies/i);
    expect(mp('onboarding')).toMatch(/training/i);
    expect(mp('leadership')).toMatch(/trust and transparency/i);
  });

  it('handles an input that matches no known domain from the user’s own words', () => {
    const out = heuristicMasterPrompt(
      { description: 'We want to know how people feel about the new book club for the whole company.' },
      [],
    );
    expect(out.masterPrompt).toContain('book club');
    expect(out.suggestedStepTitle).toMatch(/Book/);
    expect(out.suggestedStepTitle).not.toMatch(/^(Feedback Survey|Employee Feedback)$/);
  });

  it('a refinement instruction is carried into the brief', () => {
    const { masterPrompt } = heuristicMasterPrompt(
      { description: INPUTS.satisfaction, instruction: 'focus more on career growth' },
      [],
    );
    expect(masterPrompt).toContain('Additional emphasis requested: focus more on career growth');
  });

  it('uses an explicit target audience when given', () => {
    expect(heuristicMasterPrompt({ description: INPUTS.satisfaction, targetAudience: 'New joiners' }, []).masterPrompt).toContain(
      'Target audience: New joiners',
    );
  });

  it('never emits content the org has blocked', () => {
    const { masterPrompt } = heuristicMasterPrompt({ description: INPUTS.satisfaction }, ['recognition']);
    expect(masterPrompt.toLowerCase()).not.toContain('recognition');
  });
});

describe('suggestStepTitle', () => {
  it('is short and specific', () => {
    for (const text of Object.values(INPUTS)) {
      const name = suggestStepTitle(text, 'survey');
      expect(name.split(' ').length).toBeLessThanOrEqual(7);
    }
  });

  it('names the first-90-days case from the number the user gave', () => {
    expect(suggestStepTitle('Understand why new employees struggle during their first 90 days.', 'survey')).toBe(
      'First 90 Days Employee Experience',
    );
  });
});

describe('domain isolation', () => {
  it('a stray word from another domain does not leak topics in', () => {
    const { masterPrompt } = heuristicMasterPrompt({ description: INPUTS.customer }, []);
    expect(masterPrompt).not.toMatch(/work-life|team management|day-to-day work|engagement have changed/i);
  });
});
