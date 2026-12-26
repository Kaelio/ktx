import type { KtxLlmConfig } from './types.js';

function claudeApiModels(sonnet: string): Required<KtxLlmConfig['modelSlots']> {
  return {
    default: sonnet,
    triage: 'claude-haiku-4-5',
    candidateExtraction: sonnet,
    curator: 'claude-opus-4-7',
    reconcile: 'claude-opus-4-7',
    repair: 'claude-haiku-4-5',
  };
}

export const directAnthropicModels = claudeApiModels('claude-sonnet-5-5');
export const vertexAnthropicModels = claudeApiModels('claude-sonnet-4-6');
