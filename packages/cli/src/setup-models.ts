import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { resolveLocalKtxLlmConfig } from './context/llm/local-config.js';
import { runClaudeCodeAuthProbe } from './context/llm/claude-code-runtime.js';
import { formatCodexIsolationWarning } from './context/llm/codex-isolation.js';
import { runCodexAuthProbe } from './context/llm/codex-runtime.js';
import { DEFAULT_CODEX_MODEL } from './context/llm/codex-models.js';
import { resolveKtxConfigReference } from './context/core/config-reference.js';
import { type KtxProjectConfig, type KtxProjectLlmConfig, serializeKtxProjectConfig } from './context/project/config.js';
import { loadKtxProject } from './context/project/project.js';
import { markKtxSetupStateStepComplete } from './context/project/setup-config.js';
import { type KtxModelRole, KTX_MODEL_ROLES, type KtxLlmConfig } from './llm/types.js';
import { bedrockAnthropicModels, directAnthropicModels, vertexAnthropicModels } from './llm/anthropic-models.js';
import { type KtxLlmHealthCheckResult, runKtxLlmHealthCheck } from './llm/model-health.js';
import {
  formatClaudeCodePromptCachingWarning,
  ignoredClaudeCodePromptCachingFields,
} from './claude-code-prompt-caching.js';
import { createClackSpinner, type KtxCliSpinner } from './clack.js';
import type { KtxCliIo } from './cli-runtime.js';
import { withTextInputNavigation } from './prompt-navigation.js';
import { envCredentialReference, writeProjectLocalSecretReference } from './setup-secrets.js';
import {
  createKtxSetupPromptAdapter,
  type KtxSetupPromptOption,
} from './setup-prompts.js';

const ESC = String.fromCharCode(0x1b);

function yellow(text: string): string {
  return `${ESC}[33m${text}${ESC}[39m`;
}

export interface KtxSetupModelArgs {
  projectDir: string;
  inputMode: 'auto' | 'disabled';
  llmBackend?: KtxSetupLlmBackend;
  anthropicApiKeyEnv?: string;
  anthropicApiKeyFile?: string;
  vertexProject?: string;
  vertexLocation?: string;
  vertexModel?: string;
  bedrockRegion?: string;
  bedrockModel?: string;
  forcePrompt?: boolean;
  showPromptInstructions?: boolean;
  skipLlm: boolean;
}

export type KtxSetupModelResult =
  | { status: 'ready'; projectDir: string }
  | { status: 'skipped'; projectDir: string }
  | { status: 'back'; projectDir: string }
  | { status: 'missing-input'; projectDir: string }
  | { status: 'failed'; projectDir: string };

// Single source of truth for the LLM backends a user can pick during setup.
// The CLI arg parser, the interactive prompt, and the missing-backend error all
// derive from this list, so adding a backend is one edit. Order is the prompt's
// preference order (subscription backends first).
const KTX_SETUP_LLM_BACKENDS = ['claude-code', 'codex', 'anthropic', 'vertex', 'bedrock'] as const;
export type KtxSetupLlmBackend = (typeof KTX_SETUP_LLM_BACKENDS)[number];

/** Validates a raw CLI or prompt value against the setup-selectable LLM backends. */
export function isKtxSetupLlmBackend(value: string): value is KtxSetupLlmBackend {
  return KTX_SETUP_LLM_BACKENDS.some((backend) => backend === value);
}

// Display labels for the interactive provider prompt. The Record key type forces
// every backend to carry a label, so adding one to KTX_SETUP_LLM_BACKENDS fails
// to compile until its prompt option exists here.
const KTX_SETUP_LLM_BACKEND_LABELS: Record<KtxSetupLlmBackend, string> = {
  'claude-code': 'Claude subscription (Pro/Max)',
  codex: 'Codex subscription',
  anthropic: 'Anthropic API key',
  vertex: 'Google Vertex AI for Anthropic Claude',
  bedrock: 'Amazon Bedrock for Anthropic Claude',
};

/** @internal */
export interface KtxSetupModelPromptAdapter {
  select(options: { message: string; options: KtxSetupPromptOption[] }): Promise<string>;
  autocomplete(options: {
    message: string;
    placeholder?: string;
    options: KtxSetupPromptOption[];
  }): Promise<string>;
  text(options: { message: string; placeholder?: string }): Promise<string | undefined>;
  password(options: { message: string }): Promise<string | undefined>;
  cancel(message: string): void;
}

export interface KtxSetupModelDeps {
  env?: NodeJS.ProcessEnv;
  prompts?: KtxSetupModelPromptAdapter;
  healthCheck?: (config: KtxLlmConfig) => Promise<KtxLlmHealthCheckResult>;
  claudeCodeAuthProbe?: (input: {
    projectDir: string;
    model: string;
    env?: NodeJS.ProcessEnv;
  }) => Promise<{ ok: true } | { ok: false; message: string }>;
  codexAuthProbe?: (input: { projectDir: string; model: string }) => Promise<{ ok: true } | { ok: false; message: string }>;
  readGcloudProject?: () => Promise<string | undefined>;
  listGcloudProjects?: () => Promise<GcloudProjectChoice[]>;
  spinner?: () => KtxCliSpinner;
}

const ANTHROPIC_CREDENTIAL_PROMPT_CONTEXT =
  'ktx uses the key to verify Anthropic model access now and to run ingest agents that turn schemas, SQL, ' +
  'BI metadata, and docs into semantic-layer sources and wiki context. ktx.yaml stores an env: or file: ' +
  'reference, not the raw key.';

const VERTEX_PROJECT_PROMPT_CONTEXT =
  'ktx stores the selected Google Cloud project ID in ktx.yaml and uses Application Default Credentials for ' +
  'access. Project visibility depends on the signed-in Google account and organization permissions.';
const DEFAULT_VERTEX_LOCATION = 'us-east5';
const DEFAULT_BEDROCK_REGION = 'us-east-1';

type KtxSetupModels = KtxLlmConfig['modelSlots'];
type KtxSetupModelPreset = Required<KtxSetupModels>;

const CLAUDE_CODE_PRESET = {
  default: 'sonnet',
  triage: 'haiku',
  candidateExtraction: 'sonnet',
  curator: 'opus',
  reconcile: 'opus',
  repair: 'haiku',
} satisfies KtxSetupModelPreset;

const CODEX_PRESET = {
  default: DEFAULT_CODEX_MODEL,
  triage: DEFAULT_CODEX_MODEL,
  candidateExtraction: DEFAULT_CODEX_MODEL,
  curator: DEFAULT_CODEX_MODEL,
  reconcile: DEFAULT_CODEX_MODEL,
  repair: DEFAULT_CODEX_MODEL,
} satisfies KtxSetupModelPreset;

const MODEL_PRESETS = {
  anthropic: directAnthropicModels,
  vertex: vertexAnthropicModels,
  bedrock: bedrockAnthropicModels,
  'claude-code': CLAUDE_CODE_PRESET,
  codex: CODEX_PRESET,
} satisfies Record<KtxSetupLlmBackend, KtxSetupModelPreset>;

function presetForBackend(backend: KtxSetupLlmBackend): KtxSetupModelPreset {
  return MODEL_PRESETS[backend];
}

function savedModels(config: KtxProjectLlmConfig, backend: KtxSetupLlmBackend): KtxSetupModels | undefined {
  return config.provider.backend === backend && config.models.default
    ? { ...config.models, default: config.models.default }
    : undefined;
}

const execFileAsync = promisify(execFile);

type ChooseBackendResult =
  | { status: 'ready'; backend: KtxSetupLlmBackend; prompted: boolean }
  | { status: 'back' }
  | { status: 'missing-input' };

// Non-interactive setup cannot pick a provider safely: every backend needs
// something the user must supply (an API key, gcloud ADC, or a logged-in local
// CLI), so there is no credential-free default to fall back to. Name the hidden
// --llm-backend flag and its choices here instead, mirroring how the other
// automation errors guide users to the flag they need.
const MISSING_LLM_BACKEND_MESSAGE =
  `Missing LLM backend: pass --llm-backend with one of ${KTX_SETUP_LLM_BACKENDS.join(', ')}. ` +
  'claude-code and codex use local CLI authentication; anthropic also needs --anthropic-api-key-env or ' +
  '--anthropic-api-key-file, vertex also needs --vertex-project, and bedrock also needs --bedrock-region.';

type ResolvedProviderField = { status: 'ready'; ref: string; value: string };
type ProviderFieldChoice = ResolvedProviderField | { status: 'back' | 'missing-input' };

interface GcloudProjectChoice {
  projectId: string;
  name?: string;
}

function createPromptAdapter(): KtxSetupModelPromptAdapter {
  return createKtxSetupPromptAdapter({ selectCancelValue: 'back' });
}

async function defaultReadGcloudProject(): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('gcloud', ['config', 'get-value', 'project'], { encoding: 'utf8' });
    const value = stdout.trim();
    return value && value !== '(unset)' ? value : undefined;
  } catch {
    return undefined;
  }
}

async function defaultListGcloudProjects(): Promise<GcloudProjectChoice[]> {
  const { stdout } = await execFileAsync('gcloud', ['projects', 'list', '--format=json(projectId,name)'], {
    encoding: 'utf8',
  });
  const parsed = JSON.parse(stdout.trim() || '[]') as unknown;
  if (!Array.isArray(parsed)) {
    return [];
  }

  return parsed
    .map((item): GcloudProjectChoice | undefined => {
      if (!item || typeof item !== 'object') {
        return undefined;
      }
      const record = item as { projectId?: unknown; name?: unknown };
      if (typeof record.projectId !== 'string' || !record.projectId.trim()) {
        return undefined;
      }
      const name = typeof record.name === 'string' && record.name.trim() ? record.name.trim() : undefined;
      return {
        projectId: record.projectId.trim(),
        ...(name ? { name } : {}),
      };
    })
    .filter((project): project is GcloudProjectChoice => Boolean(project));
}

export function isKtxSetupLlmConfigReady(config: KtxProjectLlmConfig): boolean {
  let resolved: KtxLlmConfig | null;
  try {
    resolved = resolveLocalKtxLlmConfig(config, process.env);
  } catch {
    return false;
  }
  if (!resolved) {
    return false;
  }

  if (resolved.backend === 'vertex') {
    return typeof resolved.vertex?.location === 'string' && resolved.vertex.location.trim().length > 0;
  }

  if (resolved.backend === 'bedrock') {
    return typeof resolved.bedrock?.region === 'string' && resolved.bedrock.region.trim().length > 0;
  }

  return (
    resolved.backend === 'anthropic' ||
    resolved.backend === 'gateway' ||
    resolved.backend === 'claude-code' ||
    resolved.backend === 'codex'
  );
}

function hasUsableConfiguredLlm(config: KtxProjectConfig): boolean {
  return isKtxSetupLlmConfigReady(config.llm);
}

function buildProjectLlmConfig(
  existing: KtxProjectLlmConfig,
  provider:
    | { backend: 'anthropic'; credentialRef: string }
    | { backend: 'vertex'; vertex: { project?: string; location: string } }
    | { backend: 'bedrock'; bedrock: { region: string } }
    | { backend: 'claude-code' }
    | { backend: 'codex' },
  models: KtxSetupModels,
): KtxProjectLlmConfig {
  if (provider.backend === 'claude-code') {
    return {
      provider: { backend: 'claude-code' },
      models,
      promptCaching: existing.promptCaching,
    };
  }

  if (provider.backend === 'codex') {
    return {
      provider: { backend: 'codex' },
      models,
      promptCaching: existing.promptCaching,
    };
  }

  if (provider.backend === 'vertex') {
    return {
      provider: {
        backend: 'vertex',
        vertex: provider.vertex,
      },
      models,
      promptCaching: { ...(existing.promptCaching ?? {}), enabled: true, vertexFallbackTo5m: true },
    };
  }

  if (provider.backend === 'bedrock') {
    return {
      provider: {
        backend: 'bedrock',
        bedrock: provider.bedrock,
      },
      models,
      promptCaching: { ...(existing.promptCaching ?? {}), enabled: true },
    };
  }

  return {
    provider: {
      backend: 'anthropic',
      anthropic: { api_key: provider.credentialRef },
    },
    models,
    promptCaching: { ...(existing.promptCaching ?? {}), enabled: true },
  };
}

function buildAnthropicHealthConfig(credentialValue: string, model: string): KtxLlmConfig {
  return {
    backend: 'anthropic',
    anthropic: { apiKey: credentialValue },
    modelSlots: { default: model },
    promptCaching: { enabled: true },
  };
}

function buildVertexHealthConfig(vertex: { project?: string; location: string }, model: string): KtxLlmConfig {
  return {
    backend: 'vertex',
    vertex,
    modelSlots: { default: model },
    promptCaching: { enabled: true, vertexFallbackTo5m: true },
  };
}

function buildBedrockHealthConfig(bedrock: { region: string }, model: string): KtxLlmConfig {
  return {
    backend: 'bedrock',
    bedrock,
    modelSlots: { default: model },
    promptCaching: { enabled: true },
  };
}

type LlmCheckProvider = 'Anthropic API' | 'Vertex AI' | 'Amazon Bedrock' | 'Claude subscription' | 'Codex';

function llmCheckStartText(provider: LlmCheckProvider, model: string): string {
  return `Checking ${provider} LLM (${model}).`;
}

function startLlmCheckProgress(
  spinner: KtxCliSpinner,
  message: string,
): { succeed(msg: string): void; fail(msg: string): void } {
  spinner.start(message);
  return {
    succeed(msg: string) {
      spinner.stop(msg);
    },
    fail(msg: string) {
      spinner.error(msg);
    },
  };
}

async function validateModelWithProgress(
  provider: LlmCheckProvider,
  model: string,
  deps: KtxSetupModelDeps,
  run: () => Promise<PresetModelValidationResult>,
): Promise<PresetModelValidationResult> {
  const progress = startLlmCheckProgress((deps.spinner ?? createClackSpinner)(), llmCheckStartText(provider, model));
  let result: PresetModelValidationResult;
  try {
    result = await run();
  } catch (error) {
    progress.fail('LLM test failed');
    throw error;
  }
  if (result.ok) {
    progress.succeed(`LLM test passed (${provider}, ${model})`);
  } else {
    progress.fail('LLM test failed');
  }
  return result;
}

function formatVertexHealthFailure(message: string, vertex: { project?: string; location: string }): string {
  const trimmed = message.trim() || 'unknown error';
  if (/\binvalid_rapt\b/.test(trimmed)) {
    return 'Google requires reauthentication (invalid_rapt). Run `gcloud auth application-default login` and retry.';
  }
  if (!/^(?:HTTP )?(?:403(?: Forbidden)?|Forbidden|Permission[ _]Denied)\.?$/i.test(trimmed)) {
    return trimmed;
  }

  return (
    `${trimmed}. Check that Vertex AI API is enabled for project ${vertex.project ?? '(unknown)'}, ` +
    `Anthropic Claude model access is enabled for location ${vertex.location}, and that your Application Default ` +
    'Credentials principal has Vertex AI User (roles/aiplatform.user) or equivalent permissions.'
  );
}

async function chooseCredentialRef(
  args: KtxSetupModelArgs,
  io: KtxCliIo,
  deps: KtxSetupModelDeps,
): Promise<{ status: 'ready'; ref: string; value: string } | { status: 'back' | 'missing-input' }> {
  const env = deps.env ?? process.env;
  if (args.anthropicApiKeyEnv) {
    const ref = envCredentialReference(args.anthropicApiKeyEnv);
    const value = resolveKtxConfigReference(ref, env);
    if (!value) {
      io.stderr.write(`Missing Anthropic API key: ${args.anthropicApiKeyEnv} is not set.\n`);
      return { status: 'missing-input' };
    }
    return { status: 'ready', ref, value };
  }
  if (args.anthropicApiKeyFile) {
    const ref = `file:${args.anthropicApiKeyFile}`;
    let value: string | undefined;
    try {
      value = resolveKtxConfigReference(ref, env);
    } catch {
      value = undefined;
    }
    if (!value) {
      io.stderr.write(`Missing Anthropic API key file: ${args.anthropicApiKeyFile}\n`);
      return { status: 'missing-input' };
    }
    return { status: 'ready', ref, value };
  }
  if (args.inputMode === 'disabled') {
    io.stderr.write('Missing Anthropic API key: pass --anthropic-api-key-env or --anthropic-api-key-file.\n');
    return { status: 'missing-input' };
  }

  const prompts = deps.prompts ?? createPromptAdapter();
  if (args.showPromptInstructions !== false) {
    io.stdout.write(
      '│  Use Up/Down to move, Enter to confirm the current selection, choose Back to return to the previous step, Ctrl+C to exit.\n',
    );
  }
  while (true) {
    const choice = await prompts.select({
      message: `How should ktx find your Anthropic API key?\n\n${ANTHROPIC_CREDENTIAL_PROMPT_CONTEXT}`,
      options: [
        { value: 'paste', label: 'Paste a key and save it as a local secret file' },
        { value: 'env', label: 'Use ANTHROPIC_API_KEY from the environment' },
        { value: 'back', label: 'Back' },
      ],
    });
    if (choice === 'back') {
      return { status: 'back' };
    }
    if (choice === 'paste') {
      io.stdout.write(
        '│  ktx will save the key in .ktx/secrets/anthropic-api-key with local file permissions, then write a file: reference in ktx.yaml.\n',
      );
      const value = await prompts.password({ message: withTextInputNavigation('Anthropic API key') });
      if (value === undefined) {
        continue;
      }
      if (!value.trim()) {
        return { status: 'missing-input' };
      }
      const ref = await writeProjectLocalSecretReference({
        projectDir: args.projectDir,
        fileName: 'anthropic-api-key',
        value,
      });
      return { status: 'ready', ref, value: value.trim() };
    }

    const ref = envCredentialReference('ANTHROPIC_API_KEY');
    const value = resolveKtxConfigReference(ref, env);
    if (!value) {
      io.stderr.write('Missing Anthropic API key: ANTHROPIC_API_KEY is not set.\n');
      return { status: 'missing-input' };
    }
    return { status: 'ready', ref, value };
  }
}

export function requestedSetupLlmBackend(args: KtxSetupModelArgs): KtxSetupLlmBackend | undefined {
  if (args.llmBackend) {
    return args.llmBackend;
  }
  if (args.vertexProject || args.vertexLocation || args.vertexModel !== undefined) {
    return 'vertex';
  }
  if (args.bedrockRegion || args.bedrockModel !== undefined) {
    return 'bedrock';
  }
  if (args.anthropicApiKeyEnv || args.anthropicApiKeyFile) {
    return 'anthropic';
  }
  return undefined;
}

async function chooseBackend(
  args: KtxSetupModelArgs,
  io: KtxCliIo,
  deps: KtxSetupModelDeps,
): Promise<ChooseBackendResult> {
  const explicit = requestedSetupLlmBackend(args);
  if (explicit) {
    return { status: 'ready', backend: explicit, prompted: false };
  }
  if (args.inputMode === 'disabled') {
    io.stderr.write(`${MISSING_LLM_BACKEND_MESSAGE}\n`);
    return { status: 'missing-input' };
  }

  const prompts = deps.prompts ?? createPromptAdapter();
  if (args.showPromptInstructions !== false) {
    io.stdout.write(
      '│  Use Up/Down to move, Enter to confirm the current selection, choose Back to return to the previous step, Ctrl+C to exit.\n',
    );
  }
  const choice = await prompts.select({
    message: 'Which LLM provider should ktx use?',
    options: [
      ...KTX_SETUP_LLM_BACKENDS.map((backend) => ({ value: backend, label: KTX_SETUP_LLM_BACKEND_LABELS[backend] })),
      { value: 'back', label: 'Back' },
    ],
  });
  if (choice === 'back') {
    return { status: 'back' };
  }
  if (isKtxSetupLlmBackend(choice)) {
    return { status: 'ready', backend: choice, prompted: true };
  }
  // Options are derived from KTX_SETUP_LLM_BACKENDS, so the only other value is
  // 'back' (handled above). Treat any unexpected value as a cancel rather than
  // silently assuming a provider.
  return { status: 'back' };
}

function resolveProvidedRef(
  provider: 'Vertex AI' | 'Amazon Bedrock',
  label: string,
  ref: string,
  env: NodeJS.ProcessEnv,
  io: KtxCliIo,
): ResolvedProviderField | { status: 'missing-input' } {
  let value: string | undefined;
  try {
    value = resolveKtxConfigReference(ref, env);
  } catch {
    value = undefined;
  }
  if (!value) {
    io.stderr.write(`Missing ${provider} ${label}: ${ref} could not be resolved.\n`);
    return { status: 'missing-input' };
  }
  return { status: 'ready', ref, value };
}

function normalizeGcloudProjectId(projectId: string | undefined): string | undefined {
  const trimmed = projectId?.trim();
  return trimmed ? trimmed : undefined;
}

function orderGcloudProjects(projects: GcloudProjectChoice[], ...preferredIds: Array<string | undefined>): GcloudProjectChoice[] {
  const ordered: GcloudProjectChoice[] = [];
  const seen = new Set<string>();
  const addProject = (project: GcloudProjectChoice) => {
    const projectId = normalizeGcloudProjectId(project.projectId);
    if (!projectId || seen.has(projectId)) {
      return;
    }
    seen.add(projectId);
    const name = normalizeGcloudProjectId(project.name);
    ordered.push({
      projectId,
      ...(name ? { name } : {}),
    });
  };

  for (const id of preferredIds) {
    if (id) addProject(projects.find((project) => project.projectId.trim() === id) ?? { projectId: id });
  }
  for (const project of projects) {
    addProject(project);
  }
  return ordered;
}

function formatGcloudProjectLabel(project: GcloudProjectChoice, currentProject: string | undefined): string {
  const name = project.name && project.name !== project.projectId ? ` - ${project.name}` : '';
  const current = project.projectId === currentProject ? ' (current gcloud project)' : '';
  return `${project.projectId}${name}${current}`;
}

function formatGcloudProjectListFailure(error: unknown): string {
  const stderr = typeof (error as { stderr?: unknown })?.stderr === 'string' ? (error as { stderr: string }).stderr : '';
  const message = error instanceof Error ? error.message : '';
  const details = `${stderr}\n${message}`;
  const reason = /reauthentication failed|cannot prompt/i.test(details)
    ? 'gcloud needs reauthentication before it can list projects.'
    : 'gcloud returned an error while listing projects.';
  return [
    `Could not list Google Cloud projects with gcloud: ${reason}`,
    'Run `gcloud auth login --update-adc` in another terminal, then choose Retry loading Google Cloud projects.',
  ]
    .map((line) => yellow(line))
    .join('\n');
}

async function chooseInteractiveVertexProject(
  currentProject: string | undefined,
  savedProject: ResolvedProviderField | undefined,
  io: KtxCliIo,
  deps: KtxSetupModelDeps,
): Promise<ProviderFieldChoice> {
  const prompts = deps.prompts ?? createPromptAdapter();
  while (true) {
    let projects: GcloudProjectChoice[] = [];
    let listFailed = false;
    let listFailureMessage: string | undefined;
    try {
      projects = await (deps.listGcloudProjects ?? defaultListGcloudProjects)();
    } catch (error) {
      listFailed = true;
      listFailureMessage = formatGcloudProjectListFailure(error);
    }

    const orderedProjects = orderGcloudProjects(projects, savedProject?.value, currentProject);
    if (orderedProjects.length === 0 && !listFailed) {
      io.stdout.write('│  gcloud did not return any visible Google Cloud projects. Enter a project ID manually or choose Back.\n');
    }

    const choice = await prompts.autocomplete({
      message: `Which Google Cloud project should ktx use for Vertex AI?\n\n${[
        VERTEX_PROJECT_PROMPT_CONTEXT,
        listFailureMessage,
      ]
        .filter((value): value is string => Boolean(value))
        .join('\n\n')}`,
      placeholder: 'Type to search projects',
      options: [
        ...orderedProjects.map((project) => ({
          value: project.projectId,
          label: formatGcloudProjectLabel(project, currentProject),
        })),
        ...(listFailed ? [{ value: 'retry', label: 'Retry loading Google Cloud projects' }] : []),
        { value: 'manual', label: 'Enter a project ID manually' },
        { value: 'back', label: 'Back' },
      ],
    });
    if (choice === 'back') {
      return { status: 'back' };
    }
    if (choice === 'retry') {
      continue;
    }
    if (choice === 'manual') {
      const manual = await prompts.text({
        message: withTextInputNavigation('Google Cloud project ID'),
        placeholder: orderedProjects[0]?.projectId,
      });
      if (manual === undefined) {
        return { status: 'back' };
      }
      const project = normalizeGcloudProjectId(manual);
      return project ? { status: 'ready', ref: project, value: project } : { status: 'missing-input' };
    }

    return choice === savedProject?.value ? savedProject : { status: 'ready', ref: choice, value: choice };
  }
}

async function chooseVertexProject(
  projectRef: string | undefined,
  prompt: boolean,
  io: KtxCliIo,
  deps: KtxSetupModelDeps,
): Promise<ProviderFieldChoice> {
  const saved = projectRef ? resolveProvidedRef('Vertex AI', 'project', projectRef, deps.env ?? process.env, io) : undefined;
  if (saved && !prompt) return saved;
  const project = normalizeGcloudProjectId(await (deps.readGcloudProject ?? defaultReadGcloudProject)());
  if (prompt) {
    return chooseInteractiveVertexProject(project, saved?.status === 'ready' ? saved : undefined, io, deps);
  }
  if (project) {
    return { status: 'ready', ref: project, value: project };
  }
  io.stderr.write(
    'Missing Vertex AI project: run `gcloud config set project PROJECT_ID`, pass --vertex-project, or set GOOGLE_VERTEX_PROJECT.\n',
  );
  return { status: 'missing-input' };
}

async function chooseVertexLocation(
  locationRef: string,
  prompt: boolean,
  io: KtxCliIo,
  deps: KtxSetupModelDeps,
): Promise<ProviderFieldChoice> {
  const env = deps.env ?? process.env;
  const current = resolveProvidedRef('Vertex AI', 'location', locationRef, env, io);
  if (!prompt) return current;

  const prompts = deps.prompts ?? createPromptAdapter();
  const input = await prompts.text({
    message: withTextInputNavigation('Vertex AI location for your Claude model (e.g. eu, global, or us-east5)'),
    placeholder: current.status === 'ready' ? current.value : locationRef,
  });
  if (input === undefined) return { status: 'back' };
  return input.trim() ? resolveProvidedRef('Vertex AI', 'location', input.trim(), env, io) : current;
}

async function chooseBedrockRegion(
  regionRef: string,
  prompt: boolean,
  io: KtxCliIo,
  deps: KtxSetupModelDeps,
): Promise<ProviderFieldChoice> {
  const env = deps.env ?? process.env;
  const current = resolveProvidedRef('Amazon Bedrock', 'region', regionRef, env, io);
  if (!prompt) return current;

  const prompts = deps.prompts ?? createPromptAdapter();
  const input = await prompts.text({
    message: withTextInputNavigation('AWS region for Amazon Bedrock (e.g. us-east-1 or us-west-2)'),
    placeholder: current.status === 'ready' ? current.value : regionRef,
  });
  if (input === undefined) return { status: 'back' };
  return input.trim() ? resolveProvidedRef('Amazon Bedrock', 'region', input.trim(), env, io) : current;
}

async function persistLlmConfig(
  projectDir: string,
  provider:
    | { backend: 'anthropic'; credentialRef: string }
    | { backend: 'vertex'; vertex: { project?: string; location: string } }
    | { backend: 'bedrock'; bedrock: { region: string } }
    | { backend: 'claude-code' }
    | { backend: 'codex' },
  models: KtxSetupModels,
): Promise<void> {
  const project = await loadKtxProject({ projectDir });
  const config = {
    ...project.config,
    llm: buildProjectLlmConfig(project.config.llm, provider, models),
    scan: {
      ...project.config.scan,
      enrichment: {
        ...project.config.scan.enrichment,
        mode: 'llm' as const,
      },
    },
  };
  await writeFile(project.configPath, serializeKtxProjectConfig(config), 'utf-8');
  await markKtxSetupStateStepComplete(projectDir, 'llm');
}

function buildInteractiveRetryArgs(args: KtxSetupModelArgs, backend?: KtxSetupLlmBackend): KtxSetupModelArgs {
  return {
    projectDir: args.projectDir,
    inputMode: args.inputMode,
    ...(backend ?? args.llmBackend ? { llmBackend: backend ?? args.llmBackend } : {}),
    showPromptInstructions: false,
    skipLlm: args.skipLlm,
  };
}

type PresetModelValidationResult = { ok: true } | { ok: false; message: string };

async function validateApiModel(
  ref: string,
  provider: LlmCheckProvider,
  deps: KtxSetupModelDeps,
  configForModel: (model: string) => KtxLlmConfig,
): Promise<PresetModelValidationResult> {
  let model: string | undefined;
  try {
    model = resolveKtxConfigReference(ref, deps.env ?? process.env);
  } catch {
    return { ok: false, message: `Could not read model reference ${ref}` };
  }
  if (!model) return { ok: false, message: `Could not resolve model ${ref}` };
  const config = configForModel(model);
  return validateModelWithProgress(provider, model, deps, () => (deps.healthCheck ?? runKtxLlmHealthCheck)(config));
}

function rolesUsingModel(preset: KtxSetupModels, model: string): KtxModelRole[] {
  return KTX_MODEL_ROLES.filter((role) => preset[role] === model);
}

function formatPresetFallbackWarning(roles: KtxModelRole[], unavailableModel: string, anchorModel: string): string {
  return `LLM model ${unavailableModel} is unavailable for ${roles.join(', ')}; using ${anchorModel} for those roles.`;
}

async function validateSetupModels(
  slots: KtxSetupModels,
  validateModel: (model: string) => Promise<PresetModelValidationResult>,
  io: KtxCliIo,
  unavailableRole: 'use-default' | 'fail' = 'use-default',
): Promise<{ status: 'ready'; models: KtxSetupModels } | { status: 'failed'; model: string; message: string }> {
  const anchorModel = slots.default;
  const degraded = { ...slots };
  const models = new Set([anchorModel, ...Object.values(slots)]);
  for (const model of models) {
    const result = await validateModel(model);
    if (result.ok) {
      continue;
    }
    if (model === anchorModel || unavailableRole === 'fail') {
      return { status: 'failed', model, message: result.message };
    }
    const affectedRoles = rolesUsingModel(degraded, model);
    for (const role of affectedRoles) {
      degraded[role] = anchorModel;
    }
    io.stderr.write(`${formatPresetFallbackWarning(affectedRoles, model, anchorModel)}\n`);
  }

  return { status: 'ready', models: degraded };
}

interface CloudModelChoice {
  provider: LlmCheckProvider;
  preset: KtxSetupModels;
  interactive: boolean;
  promptTitle: string;
  modelRequiredMessage: string;
  missingModelFlagMessage: string;
  failureMessage: (model: string, message: string) => string;
  configForModel: (model: string) => KtxLlmConfig;
}

async function chooseCloudModels(
  selection: string | undefined,
  configured: KtxSetupModels | undefined,
  choice: CloudModelChoice,
  io: KtxCliIo,
  deps: KtxSetupModelDeps,
): Promise<{ status: 'ready'; models: KtxSetupModels } | { status: 'back' | 'failed' | 'missing-input' }> {
  const defaults = configured ?? choice.preset;
  let previousSelection: string | undefined;
  while (true) {
    if (selection === undefined && choice.interactive) {
      const prompts = deps.prompts ?? createPromptAdapter();
      const defaultHint = configured ? 'Press Enter to keep your configured models.' : 'Press Enter to use the preset models.';
      const input = await prompts.text({
        message: withTextInputNavigation(
          `${choice.promptTitle}\n\n` +
          'Enter an ID to use one model for all roles. ' +
          (previousSelection ? 'Press Enter to retry the same model.' : defaultHint),
        ),
        placeholder: previousSelection ?? defaults.default,
      });
      if (input === undefined) return { status: 'back' };
      selection = input.trim() || previousSelection;
    }
    if (selection !== undefined && !selection.trim()) {
      io.stderr.write(choice.modelRequiredMessage);
      return { status: 'missing-input' };
    }

    const models = selection === undefined ? defaults : { default: selection.trim() };
    const validation = await validateSetupModels(
      models,
      (ref) => validateApiModel(ref, choice.provider, deps, choice.configForModel),
      io,
      configured ? 'fail' : 'use-default',
    );
    if (validation.status === 'ready') return validation;

    io.stderr.write(choice.failureMessage(validation.model, validation.message));
    if (!choice.interactive) {
      if (!selection && !configured) {
        io.stderr.write(choice.missingModelFlagMessage);
      }
      return { status: 'failed' };
    }
    io.stderr.write('Check access and retry, enter another model ID, or press Escape to go back.\n');
    previousSelection = selection;
    selection = undefined;
  }
}

function formatBedrockHealthFailure(message: string, bedrock: { region: string }): string {
  const trimmed = message.trim() || 'unknown error';
  if (!/AccessDenied|not authorized|UnauthorizedOperation|access to the model/i.test(trimmed)) {
    return trimmed;
  }

  return (
    `${trimmed}. Check that model access is enabled for ${bedrock.region} in the Amazon Bedrock console ` +
    'and that the AWS principal can call bedrock:InvokeModel.'
  );
}

async function configureVertexModels(
  args: KtxSetupModelArgs,
  io: KtxCliIo,
  deps: KtxSetupModelDeps,
  existing: KtxProjectLlmConfig,
): Promise<KtxSetupModelResult> {
  const env = deps.env ?? process.env;
  const interactive = args.inputMode !== 'disabled' && (io.stdout.isTTY === true || deps.prompts !== undefined);
  const configured = existing.provider.backend === 'vertex' ? existing : undefined;
  const savedProject = configured?.provider.vertex?.project;
  const projectRef = args.vertexProject ?? savedProject ??
    (env.GOOGLE_VERTEX_PROJECT?.trim() ? envCredentialReference('GOOGLE_VERTEX_PROJECT') : undefined);
  const promptProject = interactive && (!projectRef || (savedProject !== undefined && !requestedSetupLlmBackend(args)));
  const locationRef = args.vertexLocation ?? configured?.provider.vertex?.location ??
    (env.GOOGLE_VERTEX_LOCATION?.trim() ? envCredentialReference('GOOGLE_VERTEX_LOCATION') : DEFAULT_VERTEX_LOCATION);
  const configuredModels = savedModels(existing, 'vertex');
  const promptLocation = interactive && !args.vertexLocation;
  let project: ProviderFieldChoice | undefined;

  while (true) {
    project ??= await chooseVertexProject(projectRef, promptProject, io, deps);
    if (project.status !== 'ready') return { status: project.status, projectDir: args.projectDir };

    const location = await chooseVertexLocation(locationRef, promptLocation, io, deps);
    if (location.status === 'missing-input') return { status: location.status, projectDir: args.projectDir };
    if (location.status === 'ready') {
      const vertex = { project: project.value, location: location.value };
      const result = await chooseCloudModels(
        args.vertexModel,
        configuredModels,
        {
          provider: 'Vertex AI',
          preset: presetForBackend('vertex'),
          interactive,
          promptTitle: 'Claude model ID enabled in Model Garden for this location',
          modelRequiredMessage: '--vertex-model requires a Claude model ID from Model Garden.\n',
          missingModelFlagMessage:
            'Pass --vertex-model with a Claude model ID enabled in Model Garden for your project and location.\n',
          failureMessage: (model, message) =>
            `Vertex AI could not run ${model} in ${vertex.location} (project ${vertex.project}). ${formatVertexHealthFailure(message, vertex)}\n`,
          configForModel: (model) => buildVertexHealthConfig(vertex, model),
        },
        io,
        deps,
      );
      if (result.status === 'ready') {
        await persistLlmConfig(args.projectDir, {
          backend: 'vertex',
          vertex: { project: project.ref, location: location.ref },
        }, result.models);
        io.stdout.write(`│  LLM ready: yes (${result.models.default})\n`);
        return { status: 'ready', projectDir: args.projectDir };
      }
      if (result.status !== 'back') return { status: result.status, projectDir: args.projectDir };
      if (promptLocation) continue;
    }
    if (!promptProject) return { status: 'back', projectDir: args.projectDir };
    project = undefined;
  }
}

async function configureBedrockModels(
  args: KtxSetupModelArgs,
  io: KtxCliIo,
  deps: KtxSetupModelDeps,
  existing: KtxProjectLlmConfig,
): Promise<KtxSetupModelResult> {
  const env = deps.env ?? process.env;
  const interactive = args.inputMode !== 'disabled' && (io.stdout.isTTY === true || deps.prompts !== undefined);
  const configured = existing.provider.backend === 'bedrock' ? existing : undefined;
  const savedRegion = configured?.provider.bedrock?.region;
  const regionRef = args.bedrockRegion ?? savedRegion ??
    (env.AWS_REGION?.trim() ? envCredentialReference('AWS_REGION') : DEFAULT_BEDROCK_REGION);
  const configuredModels = savedModels(existing, 'bedrock');
  const promptRegion = interactive && !args.bedrockRegion;

  const region = await chooseBedrockRegion(regionRef, promptRegion, io, deps);
  if (region.status !== 'ready') return { status: region.status, projectDir: args.projectDir };

  const bedrock = { region: region.value };
  const result = await chooseCloudModels(
    args.bedrockModel,
    configuredModels,
    {
      provider: 'Amazon Bedrock',
      preset: presetForBackend('bedrock'),
      interactive,
      promptTitle: 'Amazon Bedrock model ID or inference profile for your AWS account',
      modelRequiredMessage: '--bedrock-model requires a Bedrock model ID or inference profile.\n',
      missingModelFlagMessage:
        'Pass --bedrock-model with a Claude model ID or inference profile enabled in your AWS account.\n',
      failureMessage: (model, message) =>
        `Amazon Bedrock could not run ${model} in ${bedrock.region}. ${formatBedrockHealthFailure(message, bedrock)}\n`,
      configForModel: (model) => buildBedrockHealthConfig(bedrock, model),
    },
    io,
    deps,
  );
  if (result.status !== 'ready') return { status: result.status, projectDir: args.projectDir };

  await persistLlmConfig(args.projectDir, {
    backend: 'bedrock',
    bedrock: { region: region.ref },
  }, result.models);
  io.stdout.write(`│  LLM ready: yes (${result.models.default})\n`);
  return { status: 'ready', projectDir: args.projectDir };
}

export async function runKtxSetupAnthropicModelStep(
  args: KtxSetupModelArgs,
  io: KtxCliIo,
  deps: KtxSetupModelDeps = {},
): Promise<KtxSetupModelResult> {
  if (args.skipLlm) {
    io.stdout.write('│  LLM setup skipped.\n');
    return { status: 'skipped', projectDir: args.projectDir };
  }

  const project = await loadKtxProject({ projectDir: args.projectDir });
  if (
    args.forcePrompt !== true &&
    hasUsableConfiguredLlm(project.config) &&
    !requestedSetupLlmBackend(args)
  ) {
    io.stdout.write(`│  LLM ready: yes (${project.config.llm.models.default})\n`);
    return { status: 'ready', projectDir: args.projectDir };
  }

  let attemptArgs = args;

  while (true) {
    const backendChoice = await chooseBackend(attemptArgs, io, deps);
    if (backendChoice.status !== 'ready') {
      return { status: backendChoice.status, projectDir: args.projectDir };
    }

    const backendArgs = backendChoice.prompted
      ? ({ ...attemptArgs, llmBackend: backendChoice.backend, showPromptInstructions: false } satisfies KtxSetupModelArgs)
      : attemptArgs;

    if (backendChoice.backend === 'bedrock') {
      const result = await configureBedrockModels(attemptArgs, io, deps, project.config.llm);
      if (result.status === 'back' && backendChoice.prompted) {
        attemptArgs = buildInteractiveRetryArgs(args);
        continue;
      }
      return result;
    }

    if (backendChoice.backend === 'vertex') {
      const result = await configureVertexModels(attemptArgs, io, deps, project.config.llm);
      if (result.status === 'back' && backendChoice.prompted) {
        attemptArgs = buildInteractiveRetryArgs(args);
        continue;
      }
      return result;
    }

    if (backendChoice.backend === 'claude-code') {
      const preset = presetForBackend('claude-code');
      const probe = deps.claudeCodeAuthProbe ?? runClaudeCodeAuthProbe;
      const validation = await validateSetupModels(
        preset,
        (model) =>
          validateModelWithProgress('Claude subscription', model, deps, () =>
            probe({ projectDir: args.projectDir, model, env: deps.env ?? process.env }),
          ),
        io,
      );
      if (validation.status !== 'ready') {
        io.stderr.write(`${validation.message}\n`);
        return { status: 'failed', projectDir: args.projectDir };
      }
      const warning = formatClaudeCodePromptCachingWarning(
        ignoredClaudeCodePromptCachingFields(
          buildProjectLlmConfig(project.config.llm, { backend: 'claude-code' }, validation.models),
        ),
      );
      if (warning) {
        io.stderr.write(`${warning}\n`);
      }
      await persistLlmConfig(args.projectDir, { backend: 'claude-code' }, validation.models);
      io.stdout.write(`│  LLM ready: yes (${validation.models.default})\n`);
      return { status: 'ready', projectDir: args.projectDir };
    }

    if (backendChoice.backend === 'codex') {
      const preset = presetForBackend('codex');
      const probe = deps.codexAuthProbe ?? runCodexAuthProbe;
      const validation = await validateSetupModels(
        preset,
        (model) => validateModelWithProgress('Codex', model, deps, () => probe({ projectDir: args.projectDir, model })),
        io,
      );
      if (validation.status !== 'ready') {
        io.stderr.write(`${validation.message}\n`);
        return { status: 'failed', projectDir: args.projectDir };
      }
      // Prefix the clack gutter so the warning sits inside the setup frame
      // instead of breaking out of it; kept on stderr for scripted runs.
      io.stderr.write(`│  ${formatCodexIsolationWarning()}\n`);
      await persistLlmConfig(args.projectDir, { backend: 'codex' }, validation.models);
      io.stdout.write(`│  LLM ready: yes (codex, ${validation.models.default})\n`);
      return { status: 'ready', projectDir: args.projectDir };
    }

    const credential = await chooseCredentialRef(backendArgs, io, deps);
    if (credential.status === 'back' && backendChoice.prompted) {
      attemptArgs = buildInteractiveRetryArgs(args);
      continue;
    }
    if (credential.status !== 'ready') {
      return { status: credential.status, projectDir: args.projectDir };
    }

    const configuredModels = savedModels(project.config.llm, 'anthropic');
    const validation = await validateSetupModels(
      configuredModels ?? presetForBackend('anthropic'),
      (ref) => validateApiModel(ref, 'Anthropic API', deps, (model) => buildAnthropicHealthConfig(credential.value, model)),
      io,
      configuredModels ? 'fail' : 'use-default',
    );
    if (validation.status !== 'ready') {
      io.stderr.write(`Anthropic model health check failed: ${validation.message}\n`);
      if (args.inputMode === 'disabled') {
        return { status: 'failed', projectDir: args.projectDir };
      }
      io.stderr.write('Choose a different credential source or Back.\n');
      attemptArgs = buildInteractiveRetryArgs(args, backendChoice.backend);
      continue;
    }

    await persistLlmConfig(args.projectDir, { backend: 'anthropic', credentialRef: credential.ref }, validation.models);
    io.stdout.write(`│  LLM ready: yes (${validation.models.default})\n`);
    return { status: 'ready', projectDir: args.projectDir };
  }
}
