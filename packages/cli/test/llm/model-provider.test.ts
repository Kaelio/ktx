import { createAnthropic as createAnthropicSdk } from '@ai-sdk/anthropic';
import { devToolsMiddleware as defaultDevToolsMiddleware } from '@ai-sdk/devtools';
import { createVertexAnthropic } from '@ai-sdk/google-vertex/anthropic';
import { generateText, wrapLanguageModel as defaultWrapLanguageModel, type LanguageModel } from 'ai';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AiSdkKtxLlmRuntime } from '../../src/context/llm/ai-sdk-runtime.js';
import { directAnthropicModels, vertexAnthropicModels } from '../../src/llm/anthropic-models.js';
import {
  createKtxLlmProvider,
  isAnthropicProtocolModel,
  type KtxLlmProviderFactoryDeps,
} from '../../src/llm/model-provider.js';

const languageModel = (modelId: string, provider = 'test'): LanguageModel => ({ modelId, provider }) as LanguageModel;
const devtoolsMiddleware = (): ReturnType<typeof defaultDevToolsMiddleware> => ({ specificationVersion: 'v4' });
const wrapWith = (model: LanguageModel) =>
  vi.fn((_options: Parameters<typeof defaultWrapLanguageModel>[0]) => model as ReturnType<typeof defaultWrapLanguageModel>);

function extractionHarness(backend: 'anthropic' | 'vertex', model: string, stopReason: string) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({
    type: 'message', role: 'assistant', id: 'msg_1', model,
    content: [{ type: 'text', text: '{"table":"orders"}' }],
    stop_reason: stopReason, stop_sequence: null, usage: { input_tokens: 4, output_tokens: 5 },
  }));
  const llmProvider = createKtxLlmProvider({
    backend, anthropic: { apiKey: 'test-key' }, vertex: { project: 'ktx-test', location: 'us' }, modelSlots: { default: model }, // pragma: allowlist secret
  }, {
    createAnthropic: (settings) => createAnthropicSdk({ ...settings, fetch }),
    createVertexAnthropic: (settings) =>
      createVertexAnthropic({ ...settings, fetch, generateAuthToken: async () => 'test' }),
    devtoolsEnabled: false,
  });
  return { fetch, llmProvider };
}

describe('createKtxLlmProvider', () => {
  it('wraps language models with DevTools middleware when explicitly enabled', () => {
    const anthropicModel = languageModel('claude-sonnet-4-6', 'anthropic');
    const wrappedModel = languageModel('claude-sonnet-4-6', 'anthropic-devtools');
    const middleware = devtoolsMiddleware();
    const wrapLanguageModel = wrapWith(wrappedModel);
    const devToolsMiddleware = vi.fn(devtoolsMiddleware);

    const provider = createKtxLlmProvider(
      {
        backend: 'anthropic',
        anthropic: { apiKey: 'test-anthropic-key' }, // pragma: allowlist secret
        modelSlots: { default: 'claude-sonnet-4-6' },
        promptCaching: { enabled: false },
      },
      {
        createAnthropic: vi.fn(() => vi.fn(() => anthropicModel)),
        devtoolsEnabled: true,
        wrapLanguageModel,
        devToolsMiddleware,
      } satisfies KtxLlmProviderFactoryDeps,
    );

    expect(provider.getModel('default')).toBe(wrappedModel);
    expect(devToolsMiddleware).toHaveBeenCalledTimes(1);
    expect(wrapLanguageModel).toHaveBeenCalledWith({
      model: anthropicModel,
      middleware,
      modelId: 'claude-sonnet-4-6',
      providerId: 'anthropic',
    });
  });

  it('does not wrap language models by default', () => {
    const anthropicModel = languageModel('claude-sonnet-4-6', 'anthropic');
    const wrapLanguageModel = vi.fn(defaultWrapLanguageModel);
    const devToolsMiddleware = vi.fn(defaultDevToolsMiddleware);

    const provider = createKtxLlmProvider(
      {
        backend: 'anthropic',
        anthropic: { apiKey: 'test-anthropic-key' }, // pragma: allowlist secret
        modelSlots: { default: 'claude-sonnet-4-6' },
        promptCaching: { enabled: false },
      },
      {
        createAnthropic: vi.fn(() => vi.fn(() => anthropicModel)),
        devtoolsEnabled: false,
        wrapLanguageModel,
        devToolsMiddleware,
      } satisfies KtxLlmProviderFactoryDeps,
    );

    expect(provider.getModel('default')).toBe(anthropicModel);
    expect(wrapLanguageModel).not.toHaveBeenCalled();
    expect(devToolsMiddleware).not.toHaveBeenCalled();
  });

  it('wraps language models when KTX_AI_DEVTOOLS_ENABLED is true', () => {
    const originalEnv = process.env.KTX_AI_DEVTOOLS_ENABLED;
    process.env.KTX_AI_DEVTOOLS_ENABLED = 'true';
    try {
      const gatewayModel = languageModel('anthropic/claude-sonnet-4-6', 'gateway');
      const wrappedModel = languageModel('anthropic/claude-sonnet-4-6', 'gateway-devtools');
      const wrapLanguageModel = wrapWith(wrappedModel);

      const provider = createKtxLlmProvider(
        {
          backend: 'gateway',
          gateway: { baseURL: 'https://gateway.test/v1' },
          modelSlots: { default: 'anthropic/claude-sonnet-4-6' },
          promptCaching: { enabled: false },
        },
        {
          createGateway: vi.fn(() => vi.fn(() => gatewayModel)),
          wrapLanguageModel,
          devToolsMiddleware: vi.fn(devtoolsMiddleware),
        } satisfies KtxLlmProviderFactoryDeps,
      );

      expect(provider.getModel('default')).toBe(wrappedModel);
      expect(wrapLanguageModel).toHaveBeenCalledTimes(1);
    } finally {
      if (originalEnv === undefined) {
        delete process.env.KTX_AI_DEVTOOLS_ENABLED;
      } else {
        process.env.KTX_AI_DEVTOOLS_ENABLED = originalEnv;
      }
    }
  });

  it('does not wrap language models in production even when enabled', () => {
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const anthropicModel = languageModel('claude-sonnet-4-6', 'anthropic');
      const wrapLanguageModel = vi.fn(defaultWrapLanguageModel);
      const devToolsMiddleware = vi.fn(defaultDevToolsMiddleware);

      const provider = createKtxLlmProvider(
        {
          backend: 'anthropic',
          anthropic: { apiKey: 'test-anthropic-key' }, // pragma: allowlist secret
          modelSlots: { default: 'claude-sonnet-4-6' },
          promptCaching: { enabled: false },
        },
        {
          createAnthropic: vi.fn(() => vi.fn(() => anthropicModel)),
          devtoolsEnabled: true,
          wrapLanguageModel,
          devToolsMiddleware,
        } satisfies KtxLlmProviderFactoryDeps,
      );

      expect(provider.getModel('default')).toBe(anthropicModel);
      expect(wrapLanguageModel).not.toHaveBeenCalled();
      expect(devToolsMiddleware).not.toHaveBeenCalled();
    } finally {
      if (originalNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = originalNodeEnv;
      }
    }
  });

  it('uses the configured direct Anthropic credentials and endpoint', () => {
    const anthropicModel = languageModel('claude-sonnet-4-6', 'anthropic');
    const anthropic = vi.fn(() => anthropicModel);
    const createAnthropic = vi.fn(() => anthropic);

    const provider = createKtxLlmProvider(
      {
        backend: 'anthropic',
        anthropic: { apiKey: 'test-anthropic-key', baseURL: 'https://anthropic.test' }, // pragma: allowlist secret
        modelSlots: { default: 'claude-sonnet-4-6' },
        promptCaching: { enabled: false },
      },
      { createAnthropic, devtoolsEnabled: false },
    );

    expect(provider.getModel('default')).toBe(anthropicModel);
    expect(createAnthropic).toHaveBeenCalledWith({
      apiKey: 'test-anthropic-key', // pragma: allowlist secret
      baseURL: 'https://anthropic.test',
    });
    expect(anthropic).toHaveBeenCalledWith('claude-sonnet-4-6');
  });

  // Vertex Haiku extracts through a forced tool call, which Haiku accepts and the Sonnet and Opus defaults reject.
  it.each([
    ...[...new Set(Object.values(directAnthropicModels))].map((model) => ({ backend: 'anthropic' as const, model })),
    ...[vertexAnthropicModels.default, vertexAnthropicModels.curator].map((model) => ({ backend: 'vertex' as const, model })),
  ])('uses a native schema and supported parameters for $backend $model extraction', async ({ backend, model }) => {
    const { fetch, llmProvider } = extractionHarness(backend, model, 'end_turn');
    const result = await new AiSdkKtxLlmRuntime({ llmProvider }).generateObject({
      role: 'candidateExtraction', prompt: 'Extract the table name from SELECT * FROM orders',
      schema: z.object({ table: z.string() }),
    });
    expect(result).toEqual({ table: 'orders' });
    const [, init] = fetch.mock.calls[0];
    const request = JSON.parse(String(init?.body));
    expect(request.output_config?.format).toMatchObject({ type: 'json_schema' });
    expect(request).not.toHaveProperty('temperature');
    expect(request).not.toHaveProperty('tool_choice');
    expect(new Headers(init?.headers).get('anthropic-beta') ?? '').not.toContain('interleaved-thinking-2025-05-14');
  });

  it.each(['anthropic', 'vertex'] as const)('rejects %s output that failed schema enforcement', async (backend) => {
    const { llmProvider } = extractionHarness(backend, 'claude-sonnet-5-6', 'schema_enforcement_failed');
    await expect(
      new AiSdkKtxLlmRuntime({ llmProvider }).generateObject({
        role: 'candidateExtraction', prompt: 'Extract the table name', schema: z.object({ table: z.string() }),
      }),
    ).rejects.toThrow('No output generated');
  });

  it.each([
    { location: 'eu', host: 'aiplatform.eu.rep.googleapis.com', model: 'claude-haiku-5-5', expectedTemperature: undefined },
    { location: 'us', host: 'aiplatform.us.rep.googleapis.com', model: 'claude-opus-5-5', expectedTemperature: undefined },
    { location: 'us', host: 'aiplatform.us.rep.googleapis.com', model: 'claude-sonnet-5-6', expectedTemperature: undefined, expectedBeta: 'thinking-binding-controls-2026-08-01' },
    { location: 'europe-west1', host: 'europe-west1-aiplatform.googleapis.com', model: 'claude-opus-4-6', expectedTemperature: 0 },
    { location: 'global', host: 'aiplatform.googleapis.com', model: 'claude-sonnet-4-6', expectedTemperature: 0 },
  ])('sends a compatible $model request to the $location Vertex endpoint', async ({ location, host, model, expectedTemperature, expectedBeta = null }) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        type: 'message',
        role: 'assistant',
        id: 'msg_1',
        model,
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    );
    const provider = createKtxLlmProvider(
      {
        backend: 'vertex',
        vertex: { project: 'ktx-test', location },
        modelSlots: { default: model },
      },
      {
        createVertexAnthropic: (settings) =>
          createVertexAnthropic({ ...settings, fetch, generateAuthToken: async () => 'test' }),
        devtoolsEnabled: false,
      },
    );

    await generateText({ model: provider.getModel('default'), prompt: 'Hello', temperature: 0, maxRetries: 0 });

    const [url, init] = fetch.mock.calls[0];
    expect(String(url)).toBe(
      `https://${host}/v1/projects/ktx-test/locations/${location}/publishers/anthropic/models/${model}:rawPredict`,
    );
    expect(JSON.parse(String(init?.body)).temperature).toBe(expectedTemperature);
    expect(new Headers(init?.headers).get('anthropic-beta')).toBe(expectedBeta);
  });

  it('uses Gateway and supports role fallback to default', () => {
    const gatewayModel = languageModel('anthropic/claude-sonnet-4-6', 'gateway');
    const gateway = vi.fn(() => gatewayModel);
    const createGateway = vi.fn(() => gateway);

    const provider = createKtxLlmProvider(
      {
        backend: 'gateway',
        gateway: { apiKey: 'gateway-key', baseURL: 'https://gateway.test/v1' }, // pragma: allowlist secret
        modelSlots: { default: 'anthropic/claude-sonnet-4-6' },
        promptCaching: { enabled: false },
      },
      { createGateway, devtoolsEnabled: false },
    );

    expect(provider.getModel('curator')).toBe(gatewayModel);
    expect(createGateway).toHaveBeenCalledWith({
      apiKey: 'gateway-key', // pragma: allowlist secret
      baseURL: 'https://gateway.test/v1',
      headers: {
        'anthropic-beta': 'interleaved-thinking-2025-05-14,extended-cache-ttl-2025-04-11',
      },
    });
    expect(gateway).toHaveBeenCalledWith('anthropic/claude-sonnet-4-6');
  });

  it('uses explicit role overrides before default', () => {
    const anthropic = vi.fn((modelId: string) => languageModel(modelId, 'anthropic'));

    const provider = createKtxLlmProvider(
      {
        backend: 'anthropic',
        anthropic: { apiKey: 'test-anthropic-key' }, // pragma: allowlist secret
        modelSlots: {
          default: 'claude-sonnet-4-6',
          triage: 'claude-haiku-4-5',
          repair: 'claude-opus-4-7',
        },
        promptCaching: { enabled: false },
      },
      { createAnthropic: vi.fn(() => anthropic) },
    );

    expect((provider.getModel('triage') as { modelId: string }).modelId).toBe('claude-haiku-4-5');
    expect((provider.getModel('repair') as { modelId: string }).modelId).toBe('claude-opus-4-7');
    expect((provider.getModel('reconcile') as { modelId: string }).modelId).toBe('claude-sonnet-4-6');
  });

  it('emits cache markers only when enabled and the model speaks Anthropic protocol', () => {
    const provider = createKtxLlmProvider(
      {
        backend: 'gateway',
        gateway: { baseURL: 'https://gateway.test/v1' },
        modelSlots: { default: 'anthropic/claude-sonnet-4-6' },
        promptCaching: { enabled: true },
      },
      { createGateway: vi.fn(() => vi.fn((modelId: string) => languageModel(modelId, 'gateway'))) },
    );

    expect(provider.cacheMarker('1h', 'anthropic/claude-sonnet-4-6')).toEqual({
      anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } },
    });
    expect(provider.cacheMarker('1h', 'gpt-5')).toBeUndefined();
  });

  it('returns Anthropic thinking provider options', () => {
    const provider = createKtxLlmProvider(
      {
        backend: 'anthropic',
        anthropic: { apiKey: 'test-anthropic-key' }, // pragma: allowlist secret
        modelSlots: { default: 'claude-sonnet-4-6' },
        promptCaching: { enabled: false },
      },
      { createAnthropic: vi.fn(() => vi.fn((modelId: string) => languageModel(modelId, 'anthropic'))) },
    );

    expect(provider.thinkingProviderOptions('default', 12000)).toEqual({
      anthropic: {
        thinking: { type: 'enabled', budgetTokens: 12000 },
      },
    });
  });

  it('defaults prompt caching to enabled with canonical TTLs', () => {
    const provider = createKtxLlmProvider(
      {
        backend: 'gateway',
        gateway: { baseURL: 'https://gateway.test/v1' },
        modelSlots: { default: 'anthropic/claude-sonnet-4-6' },
      },
      { createGateway: vi.fn(() => vi.fn((modelId: string) => languageModel(modelId, 'gateway'))) },
    );

    expect(provider.promptCachingConfig()).toEqual({
      enabled: true,
      systemTtl: '1h',
      toolsTtl: '1h',
      historyTtl: '5m',
      cacheSystem: true,
      cacheTools: true,
      cacheHistory: true,
      vertexFallbackTo5m: false,
    });
    expect(provider.cacheMarker('1h', 'anthropic/claude-sonnet-4-6')).toEqual({
      anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } },
    });
  });

  it('preserves explicit prompt caching opt-out', () => {
    const provider = createKtxLlmProvider(
      {
        backend: 'anthropic',
        anthropic: { apiKey: 'test-anthropic-key' }, // pragma: allowlist secret
        modelSlots: { default: 'claude-sonnet-4-6' },
        promptCaching: { enabled: false },
      },
      { createAnthropic: vi.fn(() => vi.fn((modelId: string) => languageModel(modelId, 'anthropic'))) },
    );

    expect(provider.promptCachingConfig().enabled).toBe(false);
    expect(provider.cacheMarker('1h', 'claude-sonnet-4-6')).toBeUndefined();
  });

  it('throws instead of falling through when an unsupported LLM backend is passed to the AI SDK provider factory', () => {
    expect(() =>
      createKtxLlmProvider({
        backend: 'claude-code',
        modelSlots: { default: 'sonnet' },
        promptCaching: { enabled: false },
      }),
    ).toThrow('claude-code is not an AI SDK LanguageModel backend');
  });

  it('rejects codex as an AI SDK LanguageModel backend', () => {
    expect(() =>
      createKtxLlmProvider({
        backend: 'codex',
        modelSlots: { default: 'gpt-5.3-codex' },
      }),
    ).toThrow('codex is not an AI SDK LanguageModel backend');
  });

  it('creates Bedrock Anthropic models with the configured region', () => {
    const bedrockModel = languageModel('us.anthropic.claude-sonnet-4-5-20250929-v1:0', 'amazon-bedrock');
    const createBedrockAnthropic = vi.fn(() => vi.fn(() => bedrockModel));

    const provider = createKtxLlmProvider(
      {
        backend: 'bedrock',
        bedrock: { region: 'eu-central-1' },
        modelSlots: { default: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0' },
        promptCaching: { enabled: false },
      },
      { createBedrockAnthropic } satisfies KtxLlmProviderFactoryDeps,
    );

    expect(provider.getModel('default')).toBe(bedrockModel);
    expect(createBedrockAnthropic).toHaveBeenCalledWith({
      region: 'eu-central-1',
      credentialProvider: expect.any(Function),
    });
  });

  it('requires a region for the Bedrock backend', () => {
    expect(() =>
      createKtxLlmProvider({
        backend: 'bedrock',
        modelSlots: { default: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0' },
      }),
    ).toThrow('bedrock.region is required when ktx LLM backend is bedrock');
  });

  it('recognizes Bedrock model IDs as Anthropic protocol models', () => {
    expect(isAnthropicProtocolModel('us.anthropic.claude-sonnet-4-5-20250929-v1:0')).toBe(true);
    expect(isAnthropicProtocolModel('anthropic.claude-sonnet-5-5')).toBe(true);
    expect(isAnthropicProtocolModel('anthropic/claude-sonnet-4-6')).toBe(true);
    expect(isAnthropicProtocolModel('claude-sonnet-4-6')).toBe(true);
    expect(isAnthropicProtocolModel('meta.llama3-70b-instruct-v1:0')).toBe(false);
  });
});
