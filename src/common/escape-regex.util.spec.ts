import { escapeRegex } from './escape-regex.util';

describe('escapeRegex', () => {
  it('escapes every RegExp metacharacter', () => {
    expect(escapeRegex('.*+?^${}()|[]\\')).toBe(
      '\\.\\*\\+\\?\\^\\$\\{\\}\\(\\)\\|\\[\\]\\\\',
    );
  });

  it('makes the input match only itself', () => {
    const re = new RegExp(escapeRegex('a.b*(c'), 'i');
    expect(re.test('A.B*(C')).toBe(true);
    expect(re.test('axbbbc')).toBe(false);
  });

  it('neutralises catastrophic-backtracking patterns', () => {
    const re = new RegExp(escapeRegex('(a+)+$'));
    expect(re.test('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!')).toBe(false);
  });
});
