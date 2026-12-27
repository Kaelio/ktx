import { describe, expect, it } from 'vitest';
import { resolveCodexModel } from '../../../src/context/llm/codex-models.js';

describe('resolveCodexModel', () => {
  it.each([
    ['codex', 'gpt-6.2-sol'],
    ['default', 'gpt-6.2-sol'],
    ['gpt-5.3-codex-spark', 'gpt-5.3-codex-spark'],
    ['gpt-5.4', 'gpt-5.4'],
  ])('maps %s to %s', (input, expected) => {
    expect(resolveCodexModel(input)).toBe(expected);
  });

  it.each(['', '   ', 'sonnet', 'claude-sonnet-4-6'])('rejects %s', (input) => {
    expect(() => resolveCodexModel(input)).toThrow('Unsupported Codex model');
  });
});
