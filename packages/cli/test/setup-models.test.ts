import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initKtxProject } from '../src/context/project/project.js';
import { parseKtxProjectConfig } from '../src/context/project/config.js';
import { readKtxSetupState, writeKtxSetupState } from '../src/context/project/setup-config.js';
import type { KtxLlmConfig } from '../src/llm/types.js';
import type { KtxLlmHealthCheckResult } from '../src/llm/model-health.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type KtxSetupModelPromptAdapter,
  runKtxSetupAnthropicModelStep,
} from '../src/setup-models.js';

function makeIo() {
  let stdout = '';
  let stderr = '';
  return {
    io: {
      stdout: {
        isTTY: true,
        write: (chunk: string) => {
          stdout += chunk;
        },
      },
      stderr: {
        write: (chunk: string) => {
          stderr += chunk;
        },
      },
    },
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

function makeSpinnerEvents() {
  const events: string[] = [];
  const spinner = vi.fn(() => ({
    start: (msg: string) => events.push(`start:${msg}`),
    message: (msg: string) => events.push(`message:${msg}`),
    stop: (msg: string) => events.push(`stop:${msg}`),
    error: (msg: string) => events.push(`error:${msg}`),
  }));
  return { events, spinner };
}

function makePromptAdapter(options: {
  providerChoice?: string;
  selectValues?: string[];
  credentialChoice?: string;
  modelChoice?: string;
  textValues?: Array<string | undefined>;
  passwordValue?: string;
  passwordValues?: Array<string | undefined>;
}): KtxSetupModelPromptAdapter {
  const selectValues = [...(options.selectValues ?? [])];
  const textValues = [...(options.textValues ?? [])];
  const passwordValues = [...(options.passwordValues ?? [])];
  let providerPromptCount = 0;
  const choose = async ({ message }: { message: string }) => {
    if (message.includes('LLM provider')) {
      providerPromptCount += 1;
      const nextProviderChoice = selectValues[0];
      if (
        nextProviderChoice === 'anthropic' ||
        nextProviderChoice === 'vertex' ||
        nextProviderChoice === 'bedrock' ||
        nextProviderChoice === 'claude-code' ||
        nextProviderChoice === 'codex' ||
        nextProviderChoice === 'back'
      ) {
        return selectValues.shift() ?? nextProviderChoice;
      }
      if (options.credentialChoice === 'back' && providerPromptCount > 1) {
        return 'back';
      }
      return options.providerChoice ?? 'anthropic';
    }
    const nextValue = selectValues.shift();
    if (nextValue) {
      return nextValue;
    }
    if (message.includes('Anthropic API key')) {
      return options.credentialChoice ?? 'env';
    }
    return options.modelChoice ?? 'claude-sonnet-4-6';
  };
  return {
    select: vi.fn(choose),
    autocomplete: vi.fn(choose),
    text: vi.fn(async () => textValues.length > 0 ? textValues.shift() : ''),
    password: vi.fn(
      async () =>
        passwordValues.length > 0 ? passwordValues.shift() : options.passwordValue ?? 'sk-ant-pasted', // pragma: allowlist secret
    ),
    cancel: vi.fn(),
  };
}

const anthropicPreset = {
  default: 'claude-sonnet-5-6',
  triage: 'claude-haiku-5-5',
  candidateExtraction: 'claude-sonnet-5-6',
  curator: 'claude-opus-5-6',
  reconcile: 'claude-opus-5-6',
  repair: 'claude-haiku-5-5',
};

const bedrockPreset = {
  default: 'global.anthropic.claude-sonnet-5-6',
  triage: 'global.anthropic.claude-haiku-5-5',
  candidateExtraction: 'global.anthropic.claude-sonnet-5-6',
  curator: 'global.anthropic.claude-opus-5-5',
  reconcile: 'global.anthropic.claude-opus-5-5',
  repair: 'global.anthropic.claude-haiku-5-5',
};

const claudeCodePreset = {
  default: 'sonnet',
  triage: 'haiku',
  candidateExtraction: 'sonnet',
  curator: 'opus',
  reconcile: 'opus',
  repair: 'haiku',
};

const codexPreset = {
  default: 'gpt-6.2-sol',
  triage: 'gpt-6.2-sol',
  candidateExtraction: 'gpt-6.2-sol',
  curator: 'gpt-6.2-sol',
  reconcile: 'gpt-6.2-sol',
  repair: 'gpt-6.2-sol',
};

describe('setup Anthropic model step', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'ktx-setup-models-'));
    await initKtxProject({ projectDir: tempDir });
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('offers Anthropic provider paths in the preferred order', async () => {
    const prompts = makePromptAdapter({ providerChoice: 'back' });

    const result = await runKtxSetupAnthropicModelStep(
      { projectDir: tempDir, inputMode: 'auto', skipLlm: false },
      makeIo().io,
      { prompts, env: {} },
    );

    expect(result.status).toBe('back');
    expect(prompts.select).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('Which LLM provider should ktx use?'),
        options: [
          { value: 'claude-code', label: 'Claude subscription (Pro/Max)' },
          { value: 'codex', label: 'Codex subscription' },
          { value: 'anthropic', label: 'Anthropic API key' },
          { value: 'vertex', label: 'Google Vertex AI for Anthropic Claude' },
          { value: 'bedrock', label: 'Amazon Bedrock for Anthropic Claude' },
          { value: 'back', label: 'Back' },
        ],
      }),
    );
  });

  it('configures Claude Code backend and validates local auth', async () => {
    const io = makeIo();
    const authProbe = vi.fn(async () => ({ ok: true as const }));
    const { events: spinnerEvents, spinner } = makeSpinnerEvents();

    const result = await runKtxSetupAnthropicModelStep(
      {
        projectDir: tempDir,
        inputMode: 'disabled',
        llmBackend: 'claude-code',
        skipLlm: false,
      },
      io.io,
      { claudeCodeAuthProbe: authProbe, spinner },
    );

    expect(result.status).toBe('ready');
    const config = parseKtxProjectConfig(await readFile(join(tempDir, 'ktx.yaml'), 'utf-8'));
    expect(config.llm).toMatchObject({
      provider: { backend: 'claude-code' },
      models: claudeCodePreset,
    });
    expect(authProbe).toHaveBeenCalledTimes(3);
    expect(authProbe).toHaveBeenNthCalledWith(1, expect.objectContaining({ projectDir: tempDir, model: 'sonnet' }));
    expect(authProbe).toHaveBeenNthCalledWith(2, expect.objectContaining({ projectDir: tempDir, model: 'haiku' }));
    expect(authProbe).toHaveBeenNthCalledWith(3, expect.objectContaining({ projectDir: tempDir, model: 'opus' }));
    expect(spinnerEvents).toEqual([
      'start:Checking Claude subscription LLM (sonnet).',
      'stop:LLM test passed (Claude subscription, sonnet)',
      'start:Checking Claude subscription LLM (haiku).',
      'stop:LLM test passed (Claude subscription, haiku)',
      'start:Checking Claude subscription LLM (opus).',
      'stop:LLM test passed (Claude subscription, opus)',
    ]);
  });

  it('does not prompt for a Claude Code model during interactive setup', async () => {
    const io = makeIo();
    const prompts = makePromptAdapter({ selectValues: ['claude-code'] });
    const authProbe = vi.fn(async () => ({ ok: true as const }));
    const { spinner } = makeSpinnerEvents();

    const result = await runKtxSetupAnthropicModelStep(
      { projectDir: tempDir, inputMode: 'auto', skipLlm: false },
      io.io,
      { prompts, claudeCodeAuthProbe: authProbe, spinner },
    );

    expect(result.status).toBe('ready');
    expect(prompts.select).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('Which LLM provider should ktx use?'),
      }),
    );
    expect(prompts.select).not.toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('Which Claude Code model should ktx use?'),
      }),
    );
    const config = parseKtxProjectConfig(await readFile(join(tempDir, 'ktx.yaml'), 'utf-8'));
    expect(config.llm.models).toMatchObject(claudeCodePreset);
  });

  it('configures Codex backend and validates local auth', async () => {
    const io = makeIo();
    const codexAuthProbe = vi.fn(async () => ({ ok: true as const }));
    const { events: spinnerEvents, spinner } = makeSpinnerEvents();

    const result = await runKtxSetupAnthropicModelStep(
      {
        projectDir: tempDir,
        inputMode: 'disabled',
        llmBackend: 'codex',
        skipLlm: false,
      },
      io.io,
      { codexAuthProbe, spinner },
    );

    expect(result.status).toBe('ready');
    const config = parseKtxProjectConfig(await readFile(join(tempDir, 'ktx.yaml'), 'utf-8'));
    expect(config.llm).toMatchObject({
      provider: { backend: 'codex' },
      models: codexPreset,
    });
    expect(codexAuthProbe).toHaveBeenCalledTimes(1);
    expect(codexAuthProbe).toHaveBeenCalledWith(expect.objectContaining({ projectDir: tempDir, model: 'gpt-6.2-sol' }));
    expect(spinnerEvents).toEqual([
      'start:Checking Codex LLM (gpt-6.2-sol).',
      'stop:LLM test passed (Codex, gpt-6.2-sol)',
    ]);
    // The warning carries the clack gutter so it renders inside the setup frame.
    expect(io.stderr()).toContain('│  Codex backend isolation is limited');
    expect(io.stderr()).toContain('may still load user Codex config');
  });

  it('defaults the Codex model to gpt-6.2-sol when none is provided non-interactively', async () => {
    const io = makeIo();
    const codexAuthProbe = vi.fn(async () => ({ ok: true as const }));
    const { spinner } = makeSpinnerEvents();

    const result = await runKtxSetupAnthropicModelStep(
      {
        projectDir: tempDir,
        inputMode: 'disabled',
        llmBackend: 'codex',
        skipLlm: false,
      },
      io.io,
      { codexAuthProbe, spinner },
    );

    expect(result.status).toBe('ready');
    const config = parseKtxProjectConfig(await readFile(join(tempDir, 'ktx.yaml'), 'utf-8'));
    expect(config.llm).toMatchObject({
      provider: { backend: 'codex' },
      models: codexPreset,
    });
    expect(codexAuthProbe).toHaveBeenCalledTimes(1);
    expect(codexAuthProbe).toHaveBeenCalledWith(expect.objectContaining({ projectDir: tempDir, model: 'gpt-6.2-sol' }));
  });

  it('warns during Claude Code setup when existing prompt-caching fields will be ignored', async () => {
    await writeFile(
      join(tempDir, 'ktx.yaml'),
      [
        'llm:',
        '  provider:',
        '    backend: anthropic',
        '  models:',
        '    default: claude-sonnet-4-6',
        '  promptCaching:',
        '    enabled: true',
        '    systemTtl: 1h',
        '    toolsTtl: 1h',
        '    historyTtl: 5m',
        '',
      ].join('\n'),
      'utf-8',
    );
    const io = makeIo();
    const { spinner } = makeSpinnerEvents();

    const result = await runKtxSetupAnthropicModelStep(
      {
        projectDir: tempDir,
        inputMode: 'disabled',
        llmBackend: 'claude-code',
        skipLlm: false,
      },
      io.io,
      {
        claudeCodeAuthProbe: async () => ({ ok: true as const }),
        spinner,
      },
    );

    expect(result.status).toBe('ready');
    expect(io.stderr()).toContain('claude-code ignores llm.promptCaching.systemTtl');
    expect(io.stderr()).toContain('Claude Agent SDK does not expose ktx prompt-cache TTL, tool, or history markers');
  });

  it('returns from Anthropic credential Back to provider selection', async () => {
    const prompts = makePromptAdapter({ selectValues: ['anthropic', 'back', 'back'] });

    const result = await runKtxSetupAnthropicModelStep(
      { projectDir: tempDir, inputMode: 'auto', skipLlm: false },
      makeIo().io,
      { prompts, env: {} },
    );

    expect(result.status).toBe('back');
    expect(prompts.select).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        message: expect.stringContaining('Which LLM provider should ktx use?'),
      }),
    );
  });

  it('configures env credentials, selected model, prompt caching, and llm completion state', async () => {
    const io = makeIo();
    const { events: spinnerEvents, spinner } = makeSpinnerEvents();
    const result = await runKtxSetupAnthropicModelStep(
      {
        projectDir: tempDir,
        inputMode: 'disabled',
        anthropicApiKeyEnv: 'ANTHROPIC_API_KEY', // pragma: allowlist secret
        skipLlm: false,
      },
      io.io,
      {
        env: { ANTHROPIC_API_KEY: 'sk-ant-test' }, // pragma: allowlist secret
        healthCheck: vi.fn(async () => ({ ok: true as const })),
        spinner,
      },
    );

    expect(result.status).toBe('ready');
    const config = parseKtxProjectConfig(await readFile(join(tempDir, 'ktx.yaml'), 'utf-8'));
    expect(config.llm).toMatchObject({
      provider: {
        backend: 'anthropic',
        anthropic: { api_key: 'env:ANTHROPIC_API_KEY' }, // pragma: allowlist secret
      },
      models: anthropicPreset,
      promptCaching: { enabled: true },
    });
    expect(config.scan.enrichment.mode).toBe('llm');
    expect(await readFile(join(tempDir, 'ktx.yaml'), 'utf-8')).not.toContain('completed_steps:');
    expect((await readKtxSetupState(tempDir)).completed_steps).toContain('llm');
    expect(spinnerEvents).toEqual([
      'start:Checking Anthropic API LLM (claude-sonnet-5-6).',
      'stop:LLM test passed (Anthropic API, claude-sonnet-5-6)',
      'start:Checking Anthropic API LLM (claude-haiku-5-5).',
      'stop:LLM test passed (Anthropic API, claude-haiku-5-5)',
      'start:Checking Anthropic API LLM (claude-opus-5-6).',
      'stop:LLM test passed (Anthropic API, claude-opus-5-6)',
    ]);
    expect(io.stdout()).toContain('LLM ready: yes');
    expect(io.stdout()).not.toContain('sk-ant-test');
  });

  it('keeps saved Anthropic models when revalidating with replacement credentials', async () => {
    const models = { default: 'claude-sonnet-4-6', curator: 'env:CURATOR_MODEL' };
    const path = join(tempDir, 'ktx.yaml');
    await writeFile(path, JSON.stringify({ llm: { provider: { backend: 'anthropic' }, models } }));
    const healthCheck = vi.fn(async (_config: KtxLlmConfig) => ({ ok: true as const }));
    const result = await runKtxSetupAnthropicModelStep(
      { projectDir: tempDir, inputMode: 'disabled', anthropicApiKeyEnv: 'TEST_KEY', skipLlm: false }, // pragma: allowlist secret
      makeIo().io,
      { env: { TEST_KEY: 'test', CURATOR_MODEL: 'claude-opus-5-6' }, healthCheck, spinner: makeSpinnerEvents().spinner },
    );
    expect(result.status).toBe('ready');
    expect(healthCheck.mock.calls.map(([config]) => config.modelSlots.default)).toEqual(['claude-sonnet-4-6', 'claude-opus-5-6']);
    expect(parseKtxProjectConfig(await readFile(path, 'utf8')).llm.models).toEqual(models);
  });

  it('degrades unavailable Anthropic non-anchor models to the anchor before persisting', async () => {
    const io = makeIo();
    const { events: spinnerEvents, spinner } = makeSpinnerEvents();
    const healthCheck = vi
      .fn()
      .mockResolvedValueOnce({ ok: true as const })
      .mockResolvedValueOnce({ ok: false as const, message: 'model not enabled' })
      .mockResolvedValueOnce({ ok: true as const });

    const result = await runKtxSetupAnthropicModelStep(
      {
        projectDir: tempDir,
        inputMode: 'disabled',
        anthropicApiKeyEnv: 'ANTHROPIC_API_KEY', // pragma: allowlist secret
        skipLlm: false,
      },
      io.io,
      {
        env: { ANTHROPIC_API_KEY: 'sk-ant-test' }, // pragma: allowlist secret
        healthCheck,
        spinner,
      },
    );

    expect(result.status).toBe('ready');
    const config = parseKtxProjectConfig(await readFile(join(tempDir, 'ktx.yaml'), 'utf-8'));
    expect(config.llm.models).toMatchObject({
      default: 'claude-sonnet-5-6',
      triage: 'claude-sonnet-5-6',
      candidateExtraction: 'claude-sonnet-5-6',
      curator: 'claude-opus-5-6',
      reconcile: 'claude-opus-5-6',
      repair: 'claude-sonnet-5-6',
    });
    expect(io.stderr()).toContain(
      'LLM model claude-haiku-5-5 is unavailable for triage, repair; using claude-sonnet-5-6 for those roles.',
    );
    expect(spinnerEvents).toEqual([
      'start:Checking Anthropic API LLM (claude-sonnet-5-6).',
      'stop:LLM test passed (Anthropic API, claude-sonnet-5-6)',
      'start:Checking Anthropic API LLM (claude-haiku-5-5).',
      'error:LLM test failed',
      'start:Checking Anthropic API LLM (claude-opus-5-6).',
      'stop:LLM test passed (Anthropic API, claude-opus-5-6)',
    ]);
  });

  it('configures Vertex AI provider, selected model, prompt caching, and llm completion state', async () => {
    const io = makeIo();
    const healthCheck = vi.fn(async () => ({ ok: true as const }));
    const { events: spinnerEvents, spinner } = makeSpinnerEvents();

    const result = await runKtxSetupAnthropicModelStep(
      {
        projectDir: tempDir,
        inputMode: 'disabled',
        llmBackend: 'vertex',
        vertexProject: 'local-gcp-project',
        vertexLocation: 'us',
        skipLlm: false,
      },
      io.io,
      { env: {}, healthCheck, spinner },
    );

    expect(result.status).toBe('ready');
    expect(healthCheck).toHaveBeenNthCalledWith(1, {
      backend: 'vertex',
      vertex: { project: 'local-gcp-project', location: 'us' },
      modelSlots: { default: 'claude-sonnet-5-6' },
      promptCaching: { enabled: true, vertexFallbackTo5m: true },
    });
    expect(healthCheck).toHaveBeenNthCalledWith(2, {
      backend: 'vertex',
      vertex: { project: 'local-gcp-project', location: 'us' },
      modelSlots: { default: 'claude-haiku-5-5' },
      promptCaching: { enabled: true, vertexFallbackTo5m: true },
    });
    expect(healthCheck).toHaveBeenNthCalledWith(3, {
      backend: 'vertex',
      vertex: { project: 'local-gcp-project', location: 'us' },
      modelSlots: { default: 'claude-opus-5-5' },
      promptCaching: { enabled: true, vertexFallbackTo5m: true },
    });
    const config = parseKtxProjectConfig(await readFile(join(tempDir, 'ktx.yaml'), 'utf-8'));
    expect(config.llm).toMatchObject({
      provider: {
        backend: 'vertex',
        vertex: { project: 'local-gcp-project', location: 'us' },
      },
      models: { ...anthropicPreset, curator: 'claude-opus-5-5', reconcile: 'claude-opus-5-5' },
      promptCaching: { enabled: true, vertexFallbackTo5m: true },
    });
    expect(config.scan.enrichment.mode).toBe('llm');
    expect(await readFile(join(tempDir, 'ktx.yaml'), 'utf-8')).not.toContain('completed_steps:');
    expect((await readKtxSetupState(tempDir)).completed_steps).toContain('llm');
    expect(spinnerEvents).toEqual([
      'start:Checking Vertex AI LLM (claude-sonnet-5-6).',
      'stop:LLM test passed (Vertex AI, claude-sonnet-5-6)',
      'start:Checking Vertex AI LLM (claude-haiku-5-5).',
      'stop:LLM test passed (Vertex AI, claude-haiku-5-5)',
      'start:Checking Vertex AI LLM (claude-opus-5-5).',
      'stop:LLM test passed (Vertex AI, claude-opus-5-5)',
    ]);
    expect(io.stdout()).toContain('LLM ready: yes (claude-sonnet-5-6)');
  });

  it('configures Amazon Bedrock with a region, preset models, and llm completion state', async () => {
    const io = makeIo();
    const healthCheck = vi.fn(async (_config: KtxLlmConfig) => ({ ok: true as const }));

    const result = await runKtxSetupAnthropicModelStep(
      {
        projectDir: tempDir,
        inputMode: 'disabled',
        llmBackend: 'bedrock',
        bedrockRegion: 'eu-central-1',
        skipLlm: false,
      },
      io.io,
      { env: {}, healthCheck, spinner: makeSpinnerEvents().spinner },
    );

    expect(result.status).toBe('ready');
    expect(healthCheck).toHaveBeenCalledTimes(3);
    expect(healthCheck.mock.calls.map(([config]) => config.backend)).toEqual(['bedrock', 'bedrock', 'bedrock']);
    expect(healthCheck.mock.calls[0]?.[0]?.bedrock).toEqual({ region: 'eu-central-1' });
    const config = parseKtxProjectConfig(await readFile(join(tempDir, 'ktx.yaml'), 'utf-8'));
    expect(config.llm).toMatchObject({
      provider: { backend: 'bedrock', bedrock: { region: 'eu-central-1' } },
      models: bedrockPreset,
      promptCaching: { enabled: true },
    });
    expect(config.scan.enrichment.mode).toBe('llm');
    expect((await readKtxSetupState(tempDir)).completed_steps).toContain('llm');
    expect(io.stdout()).toContain('LLM ready: yes (global.anthropic.claude-sonnet-5-6)');
  });

  it('stores an AWS_REGION env reference for the Bedrock region', async () => {
    const healthCheck = vi.fn(async (_config: KtxLlmConfig) => ({ ok: true as const }));

    const result = await runKtxSetupAnthropicModelStep(
      { projectDir: tempDir, inputMode: 'disabled', llmBackend: 'bedrock', skipLlm: false },
      makeIo().io,
      { env: { AWS_REGION: 'us-west-2' }, healthCheck, spinner: makeSpinnerEvents().spinner },
    );

    expect(result.status).toBe('ready');
    expect(healthCheck.mock.calls[0]?.[0]?.bedrock).toEqual({ region: 'us-west-2' });
    const config = parseKtxProjectConfig(await readFile(join(tempDir, 'ktx.yaml'), 'utf-8'));
    expect(config.llm.provider.bedrock).toEqual({ region: 'env:AWS_REGION' });
  });

  it('uses an explicit Bedrock model for every role', async () => {
    const model = 'eu.anthropic.claude-sonnet-4-5-20250929-v1:0';
    const healthCheck = vi.fn(async (_config: KtxLlmConfig) => ({ ok: true as const }));

    const result = await runKtxSetupAnthropicModelStep(
      {
        projectDir: tempDir,
        inputMode: 'disabled',
        llmBackend: 'bedrock',
        bedrockRegion: 'eu-central-1',
        bedrockModel: model,
        skipLlm: false,
      },
      makeIo().io,
      { env: {}, healthCheck, spinner: makeSpinnerEvents().spinner },
    );

    expect(result.status).toBe('ready');
    expect(healthCheck.mock.calls.map(([config]) => config.modelSlots.default)).toEqual([model]);
    const config = parseKtxProjectConfig(await readFile(join(tempDir, 'ktx.yaml'), 'utf-8'));
    expect(config.llm.models).toEqual({ default: model });
  });

  it('fails clearly when Bedrock model access is denied', async () => {
    const io = makeIo();
    const healthCheck = vi.fn(async () => ({ ok: false as const, message: 'HTTP 403 not authorized to perform: bedrock:InvokeModel' }));

    const result = await runKtxSetupAnthropicModelStep(
      {
        projectDir: tempDir,
        inputMode: 'disabled',
        llmBackend: 'bedrock',
        bedrockRegion: 'us-east-1',
        skipLlm: false,
      },
      io.io,
      { env: {}, healthCheck, spinner: makeSpinnerEvents().spinner },
    );

    expect(result.status).toBe('failed');
    expect(io.stderr()).toContain(
      'Amazon Bedrock could not run global.anthropic.claude-sonnet-5-6 in us-east-1. HTTP 403 not authorized to perform: bedrock:InvokeModel',
    );
  });

  it.each(['auto', 'disabled'] as const)('uses only the selected Model Garden ID in %s setup', async (inputMode) => {
    const model = 'claude-opus-4-1@20250805';
    const healthCheck = vi.fn(async (config: KtxLlmConfig) => {
      return config.modelSlots.default === model
        ? { ok: true as const }
        : { ok: false as const, message: 'Unavailable' };
    });
    const prompts = makePromptAdapter({ textValues: ['eu', model, undefined, undefined] });

    const result = await runKtxSetupAnthropicModelStep(
      {
        projectDir: tempDir,
        inputMode,
        vertexProject: 'opus-only',
        skipLlm: false,
        ...(inputMode === 'disabled' ? { vertexModel: model, vertexLocation: 'eu' } : {}),
      },
      makeIo().io,
      { env: {}, healthCheck, prompts, spinner: makeSpinnerEvents().spinner },
    );

    expect(result.status).toBe('ready');
    expect(healthCheck.mock.calls.map(([config]) => config.modelSlots.default)).toEqual([model]);
    expect(healthCheck.mock.calls[0]?.[0].vertex?.location).toBe('eu');
    const config = parseKtxProjectConfig(await readFile(join(tempDir, 'ktx.yaml'), 'utf-8'));
    expect(config.llm.models).toEqual({ default: model });
    expect(config.llm.provider.vertex).toEqual({ project: 'opus-only', location: 'eu' });
  });

  it('rechecks existing Vertex model slots and references when reconfiguring without a model', async () => {
    await writeFile(join(tempDir, 'ktx.yaml'), [
      'llm:',
      '  provider:',
      '    backend: vertex',
      '    vertex: {project: opus-only, location: global}',
      '  models: {default: "env:ENABLED_MODEL", repair: custom-repair}',
    ].join('\n'));
    const healthCheck = vi.fn(async (_config: KtxLlmConfig) => ({ ok: true as const }));

    const result = await runKtxSetupAnthropicModelStep(
      { projectDir: tempDir, inputMode: 'disabled', vertexProject: 'opus-only', skipLlm: false },
      makeIo().io,
      { env: { ENABLED_MODEL: 'claude-opus-4-1@20250805' }, healthCheck, spinner: makeSpinnerEvents().spinner },
    );

    expect(result.status).toBe('ready');
    expect(healthCheck.mock.calls.map(([config]) => config.modelSlots.default)).toEqual(['claude-opus-4-1@20250805', 'custom-repair']);
    const config = parseKtxProjectConfig(await readFile(join(tempDir, 'ktx.yaml'), 'utf-8'));
    expect(config.llm.models).toEqual({ default: 'env:ENABLED_MODEL', repair: 'custom-repair' });
    expect(config.llm.provider.vertex).toEqual({ project: 'opus-only', location: 'global' });
  });

  it('shows the resolved Vertex location and keeps the reference when the user accepts it', async () => {
    const prompts = makePromptAdapter({ textValues: ['', 'my-enabled-model'] });
    const healthCheck = vi.fn(async (_config: KtxLlmConfig) => ({ ok: true as const }));
    const result = await runKtxSetupAnthropicModelStep(
      { projectDir: tempDir, inputMode: 'auto', vertexProject: 'test-project', skipLlm: false },
      makeIo().io,
      { env: { GOOGLE_VERTEX_LOCATION: 'eu' }, prompts, healthCheck, spinner: makeSpinnerEvents().spinner },
    );

    expect(result.status).toBe('ready');
    expect(prompts.text).toHaveBeenCalledWith(expect.objectContaining({ placeholder: 'eu' }));
    expect(healthCheck.mock.calls[0]?.[0].vertex?.location).toBe('eu');
    const config = parseKtxProjectConfig(await readFile(join(tempDir, 'ktx.yaml'), 'utf-8'));
    expect(config.llm.provider.vertex?.location).toBe('env:GOOGLE_VERTEX_LOCATION');
  });

  it('offers the saved project first when interactively editing a Vertex configuration', async () => {
    await writeFile(join(tempDir, 'ktx.yaml'), [
      'llm:',
      '  provider: {backend: vertex, vertex: {project: "env:CUSTOMER_PROJECT", location: global}}',
      '  models: {default: my-model}',
    ].join('\n'));
    const prompts = makePromptAdapter({ selectValues: ['vertex', 'customer'] });
    const result = await runKtxSetupAnthropicModelStep(
      { projectDir: tempDir, inputMode: 'auto', forcePrompt: true, skipLlm: false },
      makeIo().io,
      {
        env: { CUSTOMER_PROJECT: 'customer', GOOGLE_VERTEX_PROJECT: 'sandbox' },
        prompts,
        readGcloudProject: async () => 'sandbox',
        listGcloudProjects: async () => [{ projectId: 'sandbox' }],
        healthCheck: async () => ({ ok: true }),
        spinner: makeSpinnerEvents().spinner,
      },
    );

    expect(result.status).toBe('ready');
    expect(vi.mocked(prompts.autocomplete).mock.calls[0]?.[0].options[0]?.value).toBe('customer');
    const config = parseKtxProjectConfig(await readFile(join(tempDir, 'ktx.yaml'), 'utf-8'));
    expect(config.llm.provider.vertex?.project).toBe('env:CUSTOMER_PROJECT');
  });

  it('reports the rejected Vertex model and leaves the working configuration intact', async () => {
    const path = join(tempDir, 'ktx.yaml');
    const original = 'llm:\n  provider: {backend: vertex, vertex: {project: test-project, location: global}}\n  models: {default: working-model}\n';
    await writeFile(path, original);
    const io = makeIo();
    const healthCheck = vi.fn(async (_config: KtxLlmConfig) => ({ ok: false as const, message: 'Permission denied' }));

    const result = await runKtxSetupAnthropicModelStep(
      { projectDir: tempDir, inputMode: 'disabled', vertexModel: 'disabled-model', skipLlm: false },
      io.io,
      { env: {}, healthCheck, spinner: makeSpinnerEvents().spinner },
    );

    expect(result.status).toBe('failed');
    expect(healthCheck).toHaveBeenCalledWith(expect.objectContaining({
      modelSlots: { default: 'disabled-model' },
      vertex: { project: 'test-project', location: 'global' },
    }));
    expect(io.stderr()).toContain('disabled-model in global (project test-project)');
    expect(await readFile(path, 'utf-8')).toBe(original);
  });

  it('keeps explicit Vertex role overrides when a new location cannot serve them', async () => {
    const path = join(tempDir, 'ktx.yaml');
    const original = [
      'llm:',
      '  provider: {backend: vertex, vertex: {project: test-project, location: global}}',
      '  models: {default: working-model, curator: custom-curator}',
    ].join('\n');
    await writeFile(path, original);
    const io = makeIo();
    const healthCheck = async (config: KtxLlmConfig) => config.modelSlots.default === 'working-model'
      ? { ok: true as const }
      : { ok: false as const, message: 'Not available' };

    const result = await runKtxSetupAnthropicModelStep(
      { projectDir: tempDir, inputMode: 'disabled', vertexLocation: 'eu', skipLlm: false },
      io.io,
      { env: {}, healthCheck, spinner: makeSpinnerEvents().spinner },
    );

    expect(result.status).toBe('failed');
    expect(io.stderr()).toContain('custom-curator');
    expect(await readFile(path, 'utf-8')).toBe(original);
  });

  it('lets an interactive user correct an unavailable model in the same project and location', async () => {
    const prompts = makePromptAdapter({ textValues: ['wrong-model', 'enabled-model', undefined] });
    const healthCheck = vi.fn(async (config: KtxLlmConfig) => {
      return config.modelSlots.default === 'enabled-model'
        ? { ok: true as const }
        : { ok: false as const, message: 'Not found' };
    });

    const result = await runKtxSetupAnthropicModelStep(
      { projectDir: tempDir, inputMode: 'auto', vertexProject: 'my-project', vertexLocation: 'global', skipLlm: false },
      makeIo().io,
      { env: {}, healthCheck, prompts, spinner: makeSpinnerEvents().spinner },
    );

    expect(result.status).toBe('ready');
    expect(healthCheck.mock.calls.map(([config]) => config.modelSlots.default)).toEqual(['wrong-model', 'enabled-model']);
    expect(healthCheck.mock.calls[1]?.[0].vertex).toEqual({ project: 'my-project', location: 'global' });
  });

  it('retries the same selected Vertex model after the user fixes access', async () => {
    const prompts = makePromptAdapter({ textValues: ['my-enabled-model', '', undefined] });
    const healthCheck = vi.fn<(config: KtxLlmConfig) => Promise<KtxLlmHealthCheckResult>>()
      .mockResolvedValueOnce({ ok: false, message: 'Forbidden' })
      .mockResolvedValue({ ok: true });
    const result = await runKtxSetupAnthropicModelStep(
      { projectDir: tempDir, inputMode: 'auto', vertexProject: 'test-project', vertexLocation: 'eu', skipLlm: false },
      makeIo().io,
      { env: {}, healthCheck, prompts, spinner: makeSpinnerEvents().spinner },
    );

    expect(result.status).toBe('ready');
    expect(healthCheck.mock.calls.map(([config]) => config.modelSlots.default)).toEqual(['my-enabled-model', 'my-enabled-model']);
  });

  it('uses existing Vertex AI credentials without an extra auth choice', async () => {
    const io = makeIo();
    const prompts = makePromptAdapter({ selectValues: ['vertex', 'local-gcp-project'] });
    const readGcloudProject = vi.fn(async () => 'local-gcp-project');
    const listGcloudProjects = vi.fn(async () => [
      { projectId: 'local-gcp-project', name: 'Local project' },
      { projectId: 'other-gcp-project', name: 'Other project' },
    ]);
    const healthCheck = vi.fn(async () => ({ ok: true as const }));

    const result = await runKtxSetupAnthropicModelStep(
      { projectDir: tempDir, inputMode: 'auto', skipLlm: false },
      io.io,
      {
        prompts,
        env: {},
        readGcloudProject,
        listGcloudProjects,
        healthCheck,
      },
    );

    expect(result.status).toBe('ready');
    expect(prompts.select).not.toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('How should ktx authenticate with Google Vertex AI?'),
      }),
    );
    expect(readGcloudProject).toHaveBeenCalled();
    expect(listGcloudProjects).toHaveBeenCalled();
    expect(prompts.text).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('Model Garden') }));
    expect(prompts.autocomplete).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('Which Google Cloud project should ktx use for Vertex AI?'),
        options: [
          { value: 'local-gcp-project', label: 'local-gcp-project - Local project (current gcloud project)' },
          { value: 'other-gcp-project', label: 'other-gcp-project - Other project' },
          { value: 'manual', label: 'Enter a project ID manually' },
          { value: 'back', label: 'Back' },
        ],
      }),
    );
    expect(healthCheck).toHaveBeenCalledWith({
      backend: 'vertex',
      vertex: { project: 'local-gcp-project', location: 'us' },
      modelSlots: { default: 'claude-sonnet-5-6' },
      promptCaching: { enabled: true, vertexFallbackTo5m: true },
    });
    const config = parseKtxProjectConfig(await readFile(join(tempDir, 'ktx.yaml'), 'utf-8'));
    expect(config.llm.provider).toMatchObject({
      backend: 'vertex',
      vertex: { project: 'local-gcp-project', location: 'us' },
    });
  });

  it('skips the Vertex AI auth choice when Application Default Credentials are the only option', async () => {
    const io = makeIo();
    const prompts = makePromptAdapter({ selectValues: ['vertex', 'local-gcp-project'] });
    const healthCheck = vi.fn(async () => ({ ok: true as const }));

    const result = await runKtxSetupAnthropicModelStep(
      { projectDir: tempDir, inputMode: 'auto', skipLlm: false },
      io.io,
      {
        prompts,
        env: {},
        readGcloudProject: vi.fn(async () => 'local-gcp-project'),
        listGcloudProjects: vi.fn(async () => [{ projectId: 'local-gcp-project', name: 'Local project' }]),
        healthCheck,
      },
    );

    expect(result.status).toBe('ready');
    expect(prompts.select).not.toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('How should ktx authenticate with Google Vertex AI?'),
      }),
    );
    expect(prompts.autocomplete).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('Which Google Cloud project should ktx use for Vertex AI?'),
      }),
    );
    expect(healthCheck).toHaveBeenCalledWith(
      expect.objectContaining({
        backend: 'vertex',
        vertex: { project: 'local-gcp-project', location: 'us' },
      }),
    );
  });

  it('lets users choose a different visible gcloud project for Vertex AI', async () => {
    const io = makeIo();
    const prompts = makePromptAdapter({ selectValues: ['vertex', 'other-gcp-project'] });
    const healthCheck = vi.fn(async () => ({ ok: true as const }));

    const result = await runKtxSetupAnthropicModelStep(
      { projectDir: tempDir, inputMode: 'auto', skipLlm: false },
      io.io,
      {
        prompts,
        env: {},
        readGcloudProject: vi.fn(async () => 'current-gcp-project'),
        listGcloudProjects: vi.fn(async () => [
          { projectId: 'current-gcp-project', name: 'Current project' },
          { projectId: 'other-gcp-project', name: 'Other project' },
        ]),
        healthCheck,
      },
    );

    expect(result.status).toBe('ready');
    expect(healthCheck).toHaveBeenCalledWith({
      backend: 'vertex',
      vertex: { project: 'other-gcp-project', location: 'us' },
      modelSlots: { default: 'claude-sonnet-5-6' },
      promptCaching: { enabled: true, vertexFallbackTo5m: true },
    });
    const config = parseKtxProjectConfig(await readFile(join(tempDir, 'ktx.yaml'), 'utf-8'));
    expect(config.llm.provider).toMatchObject({
      backend: 'vertex',
      vertex: { project: 'other-gcp-project', location: 'us' },
    });
  });

  it('allows manual Vertex AI project entry when gcloud project listing is empty', async () => {
    const io = makeIo();
    const prompts = makePromptAdapter({ selectValues: ['vertex', 'manual'], textValues: ['manual-gcp-project'] });
    const healthCheck = vi.fn(async () => ({ ok: true as const }));

    const result = await runKtxSetupAnthropicModelStep(
      { projectDir: tempDir, inputMode: 'auto', skipLlm: false },
      io.io,
      {
        prompts,
        env: {},
        readGcloudProject: vi.fn(async () => undefined),
        listGcloudProjects: vi.fn(async () => []),
        healthCheck,
      },
    );

    expect(result.status).toBe('ready');
    expect(prompts.autocomplete).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('Which Google Cloud project should ktx use for Vertex AI?'),
        options: [
          { value: 'manual', label: 'Enter a project ID manually' },
          { value: 'back', label: 'Back' },
        ],
      }),
    );
    expect(prompts.text).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Google Cloud project ID\n│  Press Escape to go back.\n│',
      }),
    );
    expect(healthCheck).toHaveBeenCalledWith(
      expect.objectContaining({
        vertex: { project: 'manual-gcp-project', location: 'us' },
      }),
    );
  });

  it('lets users retry Vertex AI project listing after gcloud auth fails', async () => {
    const io = makeIo();
    const prompts = makePromptAdapter({ selectValues: ['vertex', 'retry', 'other-gcp-project'] });
    const listGcloudProjects = vi
      .fn()
      .mockRejectedValueOnce(new Error('Reauthentication failed. cannot prompt during non-interactive execution.'))
      .mockResolvedValueOnce([
        { projectId: 'local-gcp-project', name: 'Local project' },
        { projectId: 'other-gcp-project', name: 'Other project' },
      ]);
    const healthCheck = vi.fn(async () => ({ ok: true as const }));

    const result = await runKtxSetupAnthropicModelStep(
      { projectDir: tempDir, inputMode: 'auto', skipLlm: false },
      io.io,
      {
        prompts,
        env: {},
        readGcloudProject: vi.fn(async () => 'local-gcp-project'),
        listGcloudProjects,
        healthCheck,
      },
    );

    expect(result.status).toBe('ready');
    expect(listGcloudProjects).toHaveBeenCalledTimes(2);
    expect(prompts.autocomplete).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('Could not list Google Cloud projects with gcloud'),
        options: expect.arrayContaining([{ value: 'retry', label: 'Retry loading Google Cloud projects' }]),
      }),
    );
    expect(prompts.autocomplete).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining(
          `${String.fromCharCode(0x1b)}[33mCould not list Google Cloud projects with gcloud`,
        ),
      }),
    );
    expect(prompts.autocomplete).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('gcloud auth login --update-adc'),
      }),
    );
    expect(prompts.autocomplete).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining(
          `${String.fromCharCode(0x1b)}[33mRun \`gcloud auth login --update-adc\``,
        ),
      }),
    );
    expect(healthCheck).toHaveBeenCalledWith(
      expect.objectContaining({
        vertex: { project: 'other-gcp-project', location: 'us' },
      }),
    );
  });

  it('returns from Vertex AI project selection Back to provider selection', async () => {
    const prompts = makePromptAdapter({ selectValues: ['vertex', 'back', 'back'] });

    const result = await runKtxSetupAnthropicModelStep(
      { projectDir: tempDir, inputMode: 'auto', skipLlm: false },
      makeIo().io,
      {
        prompts,
        env: {},
        readGcloudProject: vi.fn(async () => 'current-gcp-project'),
        listGcloudProjects: vi.fn(async () => [{ projectId: 'current-gcp-project', name: 'Current project' }]),
      },
    );

    expect(result.status).toBe('back');
    expect(prompts.select).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        message: expect.stringContaining('Which LLM provider should ktx use?'),
      }),
    );
  });

  it('explains common Vertex AI Forbidden health-check causes', async () => {
    const io = makeIo();

    const result = await runKtxSetupAnthropicModelStep(
      {
        projectDir: tempDir,
        inputMode: 'disabled',
        llmBackend: 'vertex',
        vertexProject: 'kaelio-orbit-looker-20260430',
        vertexLocation: 'us-east5',
        skipLlm: false,
      },
      io.io,
      {
        env: {},
        healthCheck: vi.fn(async () => ({ ok: false as const, message: 'Forbidden' })),
      },
    );

    expect(result.status).toBe('failed');
    expect(io.stderr()).toContain('project kaelio-orbit-looker-20260430');
    expect(io.stderr()).toContain('Vertex AI API is enabled');
    expect(io.stderr()).toContain('Anthropic Claude model access');
    expect(io.stderr()).toContain('roles/aiplatform.user');
    expect(io.stderr()).toContain('--vertex-model');
  });

  it('resolves --anthropic-api-key-file for health checks and stores a file reference', async () => {
    const io = makeIo();
    const secretPath = join(tempDir, 'anthropic-api-key');
    await writeFile(secretPath, 'sk-ant-file', 'utf-8'); // pragma: allowlist secret
    const healthCheck = vi.fn(async () => ({ ok: true as const }));

    const result = await runKtxSetupAnthropicModelStep(
      {
        projectDir: tempDir,
        inputMode: 'disabled',
        anthropicApiKeyFile: secretPath,
        skipLlm: false,
      },
      io.io,
      { env: {}, healthCheck },
    );

    expect(result.status).toBe('ready');
    expect(healthCheck).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        anthropic: { apiKey: 'sk-ant-file' }, // pragma: allowlist secret
        modelSlots: { default: 'claude-sonnet-5-6' },
      }),
    );
    expect(healthCheck).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        anthropic: { apiKey: 'sk-ant-file' }, // pragma: allowlist secret
        modelSlots: { default: 'claude-haiku-5-5' },
      }),
    );
    expect(healthCheck).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        anthropic: { apiKey: 'sk-ant-file' }, // pragma: allowlist secret
        modelSlots: { default: 'claude-opus-5-6' },
      }),
    );
    const config = parseKtxProjectConfig(await readFile(join(tempDir, 'ktx.yaml'), 'utf-8'));
    expect(config.llm).toMatchObject({
      provider: {
        backend: 'anthropic',
        anthropic: { api_key: `file:${secretPath}` }, // pragma: allowlist secret
      },
      models: anthropicPreset,
    });
    expect(await readFile(join(tempDir, 'ktx.yaml'), 'utf-8')).not.toContain('completed_steps:');
    expect((await readKtxSetupState(tempDir)).completed_steps).toContain('llm');
    expect(io.stdout()).not.toContain('sk-ant-file');
  });

  it('returns missing-input when --anthropic-api-key-file points to a missing file', async () => {
    const io = makeIo();
    const missingSecretPath = join(tempDir, 'missing-anthropic-api-key');
    const healthCheck = vi.fn(async () => ({ ok: true as const }));

    const result = await runKtxSetupAnthropicModelStep(
      {
        projectDir: tempDir,
        inputMode: 'disabled',
        anthropicApiKeyFile: missingSecretPath,
        skipLlm: false,
      },
      io.io,
      { env: {}, healthCheck },
    );

    expect(result.status).toBe('missing-input');
    expect(healthCheck).not.toHaveBeenCalled();
    expect(io.stderr()).toContain(`Missing Anthropic API key file: ${missingSecretPath}`);
  });

  it('fails clearly when non-interactive setup has no LLM backend instead of assuming Anthropic', async () => {
    const io = makeIo();

    const result = await runKtxSetupAnthropicModelStep(
      { projectDir: tempDir, inputMode: 'disabled', skipLlm: false },
      io.io,
    );

    expect(result.status).toBe('missing-input');
    const stderr = io.stderr();
    expect(stderr).toContain('Missing LLM backend: pass --llm-backend');
    // Names every backend so the user can choose without reading hidden --help flags.
    expect(stderr).toContain('claude-code');
    expect(stderr).toContain('codex');
    expect(stderr).toContain('anthropic');
    expect(stderr).toContain('vertex');
    expect(stderr).toContain('bedrock');
    // Does not mislead with an Anthropic-key error the user never opted into.
    expect(stderr).not.toContain('Missing Anthropic API key');
    // Does not nudge users to skip the LLM.
    expect(stderr).not.toContain('--skip-llm');
  });

  it('writes pasted keys to .ktx/secrets and never prints the key', async () => {
    const io = makeIo();
    const prompts = makePromptAdapter({
      credentialChoice: 'paste',
      passwordValue: 'sk-ant-pasted', // pragma: allowlist secret
    });

    const result = await runKtxSetupAnthropicModelStep(
      { projectDir: tempDir, inputMode: 'auto', skipLlm: false },
      io.io,
      {
        prompts,
        env: {},
        healthCheck: vi.fn(async () => ({ ok: true as const })),
      },
    );

    expect(result.status).toBe('ready');
    await expect(readFile(join(tempDir, '.ktx/secrets/anthropic-api-key'), 'utf-8')).resolves.toBe('sk-ant-pasted\n'); // pragma: allowlist secret
    if (process.platform !== 'win32') {
      expect((await stat(join(tempDir, '.ktx/secrets/anthropic-api-key'))).mode & 0o777).toBe(0o600);
    }
    const yaml = await readFile(join(tempDir, 'ktx.yaml'), 'utf-8');
    expect(yaml).toContain('api_key: file:');
    expect(yaml).not.toContain('sk-ant-pasted');
    expect(io.stdout()).not.toContain('sk-ant-pasted');
  });

  it('opens pasted key entry directly and tells users Escape goes back', async () => {
    const prompts = makePromptAdapter({
      selectValues: ['paste'],
      passwordValue: 'sk-ant-pasted', // pragma: allowlist secret
    });

    const result = await runKtxSetupAnthropicModelStep(
      { projectDir: tempDir, inputMode: 'auto', skipLlm: false },
      makeIo().io,
      {
        prompts,
        env: {},
        healthCheck: vi.fn(async () => ({ ok: true as const })),
      },
    );

    expect(result.status).toBe('ready');
    expect(prompts.select).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'Paste Anthropic API key now?' }));
    expect(prompts.password).toHaveBeenCalledWith({
      message: 'Anthropic API key\n│  Press Escape to go back.\n│',
    });
  });

  it('does not offer skipping while choosing an Anthropic credential source', async () => {
    const prompts = makePromptAdapter({ credentialChoice: 'back' });

    const result = await runKtxSetupAnthropicModelStep(
      { projectDir: tempDir, inputMode: 'auto', skipLlm: false },
      makeIo().io,
      { prompts, env: {} },
    );

    expect(result.status).toBe('back');
    expect(prompts.select).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('How should ktx find your Anthropic API key?'),
        options: expect.not.arrayContaining([expect.objectContaining({ value: 'skip' })]),
      }),
    );
  });

  it('explains why ktx asks for an Anthropic API key', async () => {
    const io = makeIo();
    const prompts = makePromptAdapter({ credentialChoice: 'back' });
    const expectedPromptMessage = [
      'How should ktx find your Anthropic API key?',
      '',
      [
        'ktx uses the key to verify Anthropic model access now and to run ingest agents that turn schemas, SQL,',
        'BI metadata, and docs into semantic-layer sources and wiki context. ktx.yaml stores an env: or file:',
        'reference, not the raw key.',
      ].join(' '),
    ].join('\n');

    const result = await runKtxSetupAnthropicModelStep(
      { projectDir: tempDir, inputMode: 'auto', skipLlm: false },
      io.io,
      { prompts, env: {} },
    );

    expect(result.status).toBe('back');
    expect(prompts.select).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expectedPromptMessage,
      }),
    );
    expect(io.stdout()).not.toContain('ktx uses the key');
  });

  it('does not persist llm completion when the health check fails', async () => {
    const io = makeIo();
    const result = await runKtxSetupAnthropicModelStep(
      {
        projectDir: tempDir,
        inputMode: 'disabled',
        anthropicApiKeyEnv: 'ANTHROPIC_API_KEY', // pragma: allowlist secret
        skipLlm: false,
      },
      io.io,
      {
        env: { ANTHROPIC_API_KEY: 'sk-ant-test' }, // pragma: allowlist secret
        healthCheck: vi.fn(async () => ({ ok: false as const, message: '401 invalid x-api-key [redacted]' })),
      },
    );

    expect(result.status).toBe('failed');
    expect(await readFile(join(tempDir, 'ktx.yaml'), 'utf-8')).not.toContain('completed_steps:');
    expect(io.stderr()).toContain('Anthropic model health check failed: 401 invalid x-api-key [redacted]');
    expect(io.stderr()).not.toContain('sk-ant-test');
  });

  it('re-prompts after an interactive health-check failure and saves after retry success', async () => {
    const io = makeIo();
    const prompts = makePromptAdapter({ selectValues: ['env', 'env'] });
    const healthCheck = vi
      .fn()
      .mockResolvedValueOnce({ ok: false as const, message: 'model not found' })
      .mockResolvedValueOnce({ ok: true as const })
      .mockResolvedValueOnce({ ok: true as const })
      .mockResolvedValueOnce({ ok: true as const });

    const result = await runKtxSetupAnthropicModelStep(
      { projectDir: tempDir, inputMode: 'auto', skipLlm: false },
      io.io,
      {
        prompts,
        env: { ANTHROPIC_API_KEY: 'sk-ant-test' }, // pragma: allowlist secret
        healthCheck,
      },
    );

    expect(result.status).toBe('ready');
    expect(healthCheck).toHaveBeenCalledTimes(4);
    expect(prompts.select).toHaveBeenCalledTimes(3);
    expect(prompts.autocomplete).not.toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('Which Anthropic model should ktx use?'),
      }),
    );
    expect(io.stderr()).toContain('Anthropic model health check failed: model not found');
    expect(io.stderr()).toContain('Choose a different credential source or Back.');
    const config = parseKtxProjectConfig(await readFile(join(tempDir, 'ktx.yaml'), 'utf-8'));
    expect(config.llm.models).toMatchObject(anthropicPreset);
    expect(await readFile(join(tempDir, 'ktx.yaml'), 'utf-8')).not.toContain('completed_steps:');
    expect((await readKtxSetupState(tempDir)).completed_steps).toContain('llm');
    expect(io.stderr()).not.toContain('sk-ant-test');
  });

  it('leaves setup incomplete when skipped', async () => {
    const result = await runKtxSetupAnthropicModelStep(
      { projectDir: tempDir, inputMode: 'disabled', skipLlm: true },
      makeIo().io,
    );

    expect(result.status).toBe('skipped');
    expect(await readFile(join(tempDir, 'ktx.yaml'), 'utf-8')).not.toContain('completed_steps:');
  });

  it('returns back without writing config when Back is selected', async () => {
    const prompts = makePromptAdapter({ credentialChoice: 'back' });
    const result = await runKtxSetupAnthropicModelStep(
      { projectDir: tempDir, inputMode: 'auto', skipLlm: false },
      makeIo().io,
      { prompts, env: {} },
    );

    expect(result.status).toBe('back');
    const config = parseKtxProjectConfig(await readFile(join(tempDir, 'ktx.yaml'), 'utf-8'));
    expect(config.llm.provider.backend).toBe('none');
  });

  it('returns from pasted key entry Escape to credential selection and can use env credentials', async () => {
    const prompts = makePromptAdapter({ selectValues: ['paste', 'env'], passwordValues: [undefined] });

    const result = await runKtxSetupAnthropicModelStep(
      { projectDir: tempDir, inputMode: 'auto', skipLlm: false },
      makeIo().io,
      {
        prompts,
        env: { ANTHROPIC_API_KEY: 'sk-ant-env' }, // pragma: allowlist secret
        healthCheck: vi.fn(async () => ({ ok: true as const })),
      },
    );

    expect(result.status).toBe('ready');
    expect(prompts.password).toHaveBeenCalledWith({
      message: 'Anthropic API key\n│  Press Escape to go back.\n│',
    });
    await expect(readFile(join(tempDir, '.ktx/secrets/anthropic-api-key'), 'utf-8')).rejects.toMatchObject({
      code: 'ENOENT',
    });
    const config = parseKtxProjectConfig(await readFile(join(tempDir, 'ktx.yaml'), 'utf-8'));
    expect(config.llm.provider).toMatchObject({
      backend: 'anthropic',
      anthropic: { api_key: 'env:ANTHROPIC_API_KEY' }, // pragma: allowlist secret
    });
  });

  it('preserves already completed llm setup when no model args request changes', async () => {
    await mkdir(join(tempDir, '.ktx'), { recursive: true });
    await initKtxProject({ projectDir: tempDir, force: true });
    await writeFile(
      join(tempDir, 'ktx.yaml'),
      [
        'setup:',
        '  database_connection_ids: []',
        'connections: {}',
        'llm:',
        '  provider:',
        '    backend: anthropic',
        '    anthropic:',
        '      api_key: env:ANTHROPIC_API_KEY', // pragma: allowlist secret
        '  models:',
        '    default: claude-sonnet-4-6',
        'ingest:',
        '  embeddings:',
        '    backend: none',
        '    dimensions: 8',
      ].join('\n'),
      'utf-8',
    );
    await writeKtxSetupState(tempDir, { completed_steps: ['project', 'llm'] });

    const healthCheck = vi.fn(async () => ({ ok: true as const }));
    await expect(
      runKtxSetupAnthropicModelStep({ projectDir: tempDir, inputMode: 'disabled', skipLlm: false }, makeIo().io, {
        env: { ANTHROPIC_API_KEY: 'sk-ant-test' }, // pragma: allowlist secret
        healthCheck,
      }),
    ).resolves.toMatchObject({ status: 'ready' });
    expect(healthCheck).not.toHaveBeenCalled();
  });

  it.each([
    {
      backend: 'vertex',
      providerLines: ['    backend: vertex', '    vertex:', '      project: kaelio-dev', '      location: us-east5'],
      model: 'claude-sonnet-4-6',
    },
    {
      backend: 'gateway',
      providerLines: ['    backend: gateway', '    gateway:', '      api_key: env:AI_GATEWAY_API_KEY'],
      model: 'anthropic/claude-sonnet-4-6',
    },
  ])('preserves already configured $backend llm setup without asking for Anthropic credentials', async (fixture) => {
    await writeFile(
      join(tempDir, 'ktx.yaml'),
      [
        'setup:',
        '  database_connection_ids: []',
        'connections: {}',
        'llm:',
        '  provider:',
        ...fixture.providerLines,
        '  models:',
        `    default: ${fixture.model}`,
        'ingest:',
        '  embeddings:',
        '    backend: none',
        '    dimensions: 8',
      ].join('\n'),
      'utf-8',
    );
    await writeKtxSetupState(tempDir, { completed_steps: ['project', 'llm'] });

    const healthCheck = vi.fn(async () => ({ ok: true as const }));
    const io = makeIo();
    await expect(
      runKtxSetupAnthropicModelStep({ projectDir: tempDir, inputMode: 'disabled', skipLlm: false }, io.io, {
        healthCheck,
      }),
    ).resolves.toMatchObject({ status: 'ready' });

    expect(healthCheck).not.toHaveBeenCalled();
    expect(io.stdout()).toContain(`LLM ready: yes (${fixture.model})`);
    expect(io.stderr()).not.toContain('Anthropic');
  });
});
