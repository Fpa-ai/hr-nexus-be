import {
  assessTopicCoverage,
  buildTakeaway,
  isSubstantive,
  shortTakeaway,
  wantsToSkip,
} from './topic-pacing';

describe('topic-pacing', () => {
  describe('isSubstantive', () => {
    it.each(['idk', 'fine', 'ok', 'not sure', 'no', '', '   ', 'too busy'])(
      'rejects vague/short reply %p',
      (text) => expect(isSubstantive(text)).toBe(false),
    );
    it('accepts a reply with real content', () => {
      expect(isSubstantive('Deadlines keep shifting without warning')).toBe(true);
    });
  });

  describe('wantsToSkip', () => {
    it.each([
      'skip this topic',
      "let's move on",
      'can we go to the next topic?',
      'I would rather not talk about this',
      'skip',
      'pass',
    ])('detects %p', (text) => expect(wantsToSkip(text)).toBe(true));
    it('does not treat normal answers as skips', () => {
      expect(wantsToSkip('My workload is heavy and I skip lunch most days')).toBe(false);
      expect(wantsToSkip(null)).toBe(false);
    });
  });

  describe('assessTopicCoverage', () => {
    it('needs follow-up with no replies or a single short/vague reply', () => {
      expect(assessTopicCoverage([]).status).toBe('needs_followup');
      expect(assessTopicCoverage(['idk']).status).toBe('needs_followup');
      expect(assessTopicCoverage(['Pretty good overall I think']).status).toBe('needs_followup');
    });
    it('is covered after two substantive replies', () => {
      expect(
        assessTopicCoverage(['Deadlines keep shifting a lot', 'It happens mostly on Fridays']).status,
      ).toBe('covered');
    });
    it('is covered by one detailed reply', () => {
      const long = Array.from({ length: 32 }, (_, i) => `word${i}`).join(' ');
      expect(assessTopicCoverage([long]).status).toBe('covered');
    });
    it('vague replies never add up to coverage', () => {
      expect(assessTopicCoverage(['idk', 'fine', 'ok']).status).toBe('needs_followup');
    });
    it('an explicit skip request advances even with nothing substantive', () => {
      expect(assessTopicCoverage(['skip this one']).status).toBe('skip');
    });
  });

  it('buildTakeaway / shortTakeaway never invent content', () => {
    expect(buildTakeaway(['a b c d'], false)).toBe('a b c d');
    expect(buildTakeaway([], true)).toMatch(/move on/i);
    expect(shortTakeaway('x '.repeat(200), 50).length).toBeLessThanOrEqual(52);
  });
});
