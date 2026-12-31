import type { KtxLlmConfig } from './types.js';

function claudeApiModels(opus: string, prefix = ''): Required<KtxLlmConfig['modelSlots']> {
  return {
    default: `${prefix}claude-sonnet-5-6`,
    triage: `${prefix}claude-haiku-5-5`,
    candidateExtraction: `${prefix}claude-sonnet-5-6`,
    curator: `${prefix}${opus}`,
    reconcile: `${prefix}${opus}`,
    repair: `${prefix}claude-haiku-5-5`,
  };
}

export const directAnthropicModels = claudeApiModels('claude-opus-5-6');
// Vertex rejects Opus 5.6 until the project turns on data sharing with Anthropic.
export const vertexAnthropicModels = claudeApiModels('claude-opus-5-5');
// Global inference profiles work in every commercial AWS region. Bedrock rejects Opus 5.6 until the account allows data retention.
export const bedrockAnthropicModels = claudeApiModels('claude-opus-5-5', 'global.anthropic.');
