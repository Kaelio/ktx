import { APICallError, generateText, RetryError } from 'ai';
import { z } from 'zod';
import { describeError } from '../error-message.js';
import { createKtxLlmProvider, type KtxLlmProviderFactoryDeps } from './model-provider.js';
import type { KtxLlmConfig } from './types.js';

export type KtxLlmHealthCheckResult = { ok: true } | { ok: false; message: string };

interface KtxLlmHealthCheckDeps extends Omit<KtxLlmProviderFactoryDeps, 'generateText'> {
  generateText?: (options: Parameters<typeof generateText>[0]) => Promise<unknown>;
}

export interface KtxLlmHealthCheckOptions {
  prompt?: string;
  timeoutMs?: number;
  deps?: KtxLlmHealthCheckDeps;
}

const googleErrorSchema = z.object({
  error: z.object({
    message: z.string(),
    status: z.string().optional(),
    details: z.array(z.object({ reason: z.string().optional() })).optional(),
  }),
});

function googleErrorDetail(body: string): string | undefined {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return undefined;
  }
  const parsed = googleErrorSchema.safeParse(Array.isArray(value) ? value[0] : value);
  if (!parsed.success) return undefined;
  const { message, status, details } = parsed.data.error;
  const reason = details?.find((detail) => detail.reason)?.reason ?? status;
  return [reason, message].filter(Boolean).join(': ');
}

function healthFailureMessage(error: unknown, backend: KtxLlmConfig['backend']): string {
  const cause = RetryError.isInstance(error) ? error.lastError : error;
  if (!APICallError.isInstance(cause)) return describeError(cause);

  const detail = backend === 'vertex' && cause.responseBody ? googleErrorDetail(cause.responseBody) : undefined;
  const status = cause.statusCode === undefined ? undefined : `HTTP ${cause.statusCode}`;
  return [status, detail || cause.message].filter(Boolean).join(' ') || 'Model request failed';
}

function redactHealthCheckMessage(message: string, config: KtxLlmConfig): string {
  const secrets = [config.anthropic?.apiKey, config.gateway?.apiKey].filter(
    (value): value is string => typeof value === 'string' && value.length > 0,
  );
  return secrets.reduce((current, secret) => current.split(secret).join('[redacted]'), message);
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => reject(new Error(`LLM health check timed out after ${timeoutMs}ms`)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}

export async function runKtxLlmHealthCheck(
  config: KtxLlmConfig,
  options: KtxLlmHealthCheckOptions = {},
): Promise<KtxLlmHealthCheckResult> {
  try {
    const { generateText: runGenerateTextOverride, ...providerDeps } = options.deps ?? {};
    const provider = createKtxLlmProvider(config, { ...providerDeps, devtoolsEnabled: false });
    const runGenerateText = runGenerateTextOverride ?? generateText;
    await withTimeout(
      runGenerateText({
        model: provider.getModel('default'),
        prompt: options.prompt ?? 'Reply with exactly: ok',
        maxOutputTokens: 8,
      }),
      options.timeoutMs ?? 15_000,
    );
    return { ok: true };
  } catch (error) {
    const message = healthFailureMessage(error, config.backend);
    return { ok: false, message: redactHealthCheckMessage(message, config) };
  }
}
