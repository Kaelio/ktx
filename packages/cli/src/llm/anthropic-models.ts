import type { KtxLlmConfig } from './types.js';

function claudeApiModels(opus: string): Required<KtxLlmConfig['modelSlots']> {
  return {
    default: 'claude-sonnet-5-6',
    triage: 'claude-haiku-5-5',
    candidateExtraction: 'claude-sonnet-5-6',
    curator: opus,
    reconcile: opus,
    repair: 'claude-haiku-5-5',
  };
}

export const directAnthropicModels = claudeApiModels('claude-opus-5-6');
// Vertex rejects Opus 5.6 until the project turns on data sharing with Anthropic.
export const vertexAnthropicModels = claudeApiModels('claude-opus-5-5');
