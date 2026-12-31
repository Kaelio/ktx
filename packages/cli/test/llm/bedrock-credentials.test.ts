import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runKtxLlmHealthCheck } from '../../src/llm/model-health.js';
import type { KtxLlmConfig } from '../../src/llm/types.js';

const config: KtxLlmConfig = {
  backend: 'bedrock',
  bedrock: { region: 'eu-central-1' },
  modelSlots: { default: 'global.anthropic.claude-sonnet-5-6' },
};

describe('Amazon Bedrock requests', () => {
  let dir: string;
  let server: Server;
  let requests: Array<{ url?: string; authorization?: string }>;
  let reply: { status: number; body: unknown };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ktx-bedrock-'));
    requests = [];
    reply = {
      status: 200,
      body: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-5-6',
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    };
    server = createServer((request, response) => {
      requests.push({ url: request.url, authorization: request.headers.authorization });
      response.writeHead(reply.status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(reply.body));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    await writeFile(
      join(dir, 'credentials'),
      '[analytics]\naws_access_key_id = PROFILEKEY\naws_secret_access_key = not-a-secret\n', // pragma: allowlist secret
    );
    vi.stubEnv('AWS_ENDPOINT_URL_BEDROCK_RUNTIME', `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    vi.stubEnv('AWS_SHARED_CREDENTIALS_FILE', join(dir, 'credentials'));
    vi.stubEnv('AWS_CONFIG_FILE', join(dir, 'config'));
    vi.stubEnv('AWS_PROFILE', 'analytics');
    vi.stubEnv('AWS_ACCESS_KEY_ID', undefined);
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', undefined);
    vi.stubEnv('AWS_BEARER_TOKEN_BEDROCK', undefined);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });

  it('signs with the shared profile for the configured region', async () => {
    await expect(runKtxLlmHealthCheck(config)).resolves.toEqual({ ok: true });

    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe('/model/global.anthropic.claude-sonnet-5-6/invoke');
    expect(requests[0]?.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=PROFILEKEY\/\d+\/eu-central-1\/bedrock\//);
  });

  it('prefers a Bedrock API key', async () => {
    vi.stubEnv('AWS_BEARER_TOKEN_BEDROCK', 'bedrock-key');

    await expect(runKtxLlmHealthCheck(config)).resolves.toEqual({ ok: true });

    expect(requests[0]?.authorization).toBe('Bearer bedrock-key');
  });

  it('reports the reason AWS returned', async () => {
    reply = { status: 403, body: { message: 'Model access is denied.' } };

    await expect(runKtxLlmHealthCheck(config)).resolves.toEqual({
      ok: false,
      message: 'HTTP 403 Model access is denied.',
    });
  });
});
