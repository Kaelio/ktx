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

// Bedrock model IDs are the US cross-region inference profiles; inference
// profile prefixes differ per region, so non-US deployments override the model
// slots with their own profile IDs.
export const bedrockAnthropicModels = {
  default: 'us.anthropic.claude-sonnet-5-5',
  triage: 'us.anthropic.claude-haiku-5-5',
  candidateExtraction: 'us.anthropic.claude-sonnet-5-5',
  curator: 'us.anthropic.claude-opus-4-7',
  reconcile: 'us.anthropic.claude-opus-4-7',
  repair: 'us.anthropic.claude-haiku-5-5',
} satisfies Required<KtxLlmConfig['modelSlots']>;
