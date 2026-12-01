import { createVertexAnthropic } from '@ai-sdk/google-vertex/anthropic';
import { wrapLanguageModel as defaultWrapLanguageModel } from 'ai';
import { describe, expect, it, vi } from 'vitest';
import { runKtxLlmHealthCheck } from '../../src/llm/model-health.js';

const anthropicModel = { modelId: 'claude-sonnet-4-6' } as never;

describe('ktx LLM health check', () => {
  const googleError = {
    error: {
      status: 'PERMISSION_DENIED',
      message: 'Enable the API for this project.',
      details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED' }],
    },
  };
  it.each([
    { status: 403, body: JSON.stringify(googleError), expected: 'HTTP 403 SERVICE_DISABLED: Enable the API for this project.' },
    { status: 403, body: JSON.stringify([googleError]), expected: 'HTTP 403 SERVICE_DISABLED: Enable the API for this project.' },
    { status: 404, body: '<html>internal proxy details</html>', expected: 'HTTP 404' },
  ])('reports Vertex HTTP $status with an empty SDK message', async ({ status, body, expected }) => {
    const result = await runKtxLlmHealthCheck({
      backend: 'vertex', vertex: { project: 'example', location: 'eu' }, modelSlots: { default: 'claude-haiku-5-5' },
    }, {
      deps: {
        createVertexAnthropic: (settings) => createVertexAnthropic({
          ...settings, generateAuthToken: async () => 'test', fetch: async () => new Response(body, { status }),
        }),
      },
    });
    expect(result).toEqual({ ok: false, message: expected });
  });

  it('runs a minimal non-streaming model call through the configured provider', async () => {
    const generateText = vi.fn(async () => ({ text: 'ok' }));
    const createAnthropic = vi.fn(() => vi.fn(() => anthropicModel));
    const wrapLanguageModel = vi.fn(defaultWrapLanguageModel);

    await expect(
      runKtxLlmHealthCheck(
        {
          backend: 'anthropic',
          anthropic: { apiKey: 'sk-ant-test' }, // pragma: allowlist secret
          modelSlots: { default: 'claude-sonnet-4-6' },
        },
        { deps: { createAnthropic, generateText, devtoolsEnabled: true, wrapLanguageModel } },
      ),
    ).resolves.toEqual({ ok: true });

    expect(createAnthropic).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: 'sk-ant-test', // pragma: allowlist secret
      }),
    );
    expect(generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        model: anthropicModel,
        prompt: 'Reply with exactly: ok',
        maxOutputTokens: 8,
      }),
    );
    expect(generateText).toHaveBeenCalledWith(expect.not.objectContaining({ temperature: expect.anything() }));
    expect(wrapLanguageModel).not.toHaveBeenCalled();
  });

  it('returns a failed result without exposing secret values', async () => {
    const generateText = vi.fn(async () => {
      throw new Error('401 invalid x-api-key sk-ant-secret');
    });

    await expect(
      runKtxLlmHealthCheck(
        {
          backend: 'anthropic',
          anthropic: { apiKey: 'sk-ant-secret' }, // pragma: allowlist secret
          modelSlots: { default: 'claude-sonnet-4-6' },
        },
        {
          deps: {
            createAnthropic: vi.fn(() => vi.fn(() => anthropicModel)),
            generateText,
          },
        },
      ),
    ).resolves.toEqual({
      ok: false,
      message: '401 invalid x-api-key [redacted]',
    });
  });

  it('reports claude-code as unsupported by the AI SDK health check', async () => {
    const result = await runKtxLlmHealthCheck({
      backend: 'claude-code',
      modelSlots: { default: 'sonnet' },
      promptCaching: { enabled: false },
    });

    expect(result).toEqual({
      ok: false,
      message: expect.stringContaining('claude-code is not an AI SDK LanguageModel backend'),
    });
  });
});
