import type { KtxLlmRuntimePort } from '../../context/llm/runtime-port.js';
import type { KtxSqlDialect } from '../connections/dialects.js';
import type { KtxScanRelationshipConfig } from '../project/config.js';
import { listKtxDistinctValues } from './distinct-values.js';
import type { KtxEnrichedRelationship, KtxEnrichedSchema, KtxRelationshipUpdate } from './enrichment-types.js';
import {
  generateKtxRelationshipDiscoveryCandidates,
  type KtxRelationshipDiscoveryCandidate,
  mergeKtxRelationshipDiscoveryCandidates,
} from './relationship-candidates.js';
import {
  discoverKtxCompositeRelationships,
  type KtxCompositeRelationshipCandidate,
} from './relationship-composite-candidates.js';
import {
  createKtxRelationshipDetectionBudget,
  type KtxRelationshipDetectionBudget,
  type KtxRelationshipDetectionStopReason,
} from './relationship-detection-budget.js';
import { collectKtxFormalMetadataRelationships } from './relationship-formal-metadata.js';
import {
  type KtxResolvedRelationshipDiscoveryCandidate,
  resolveKtxRelationshipGraph,
} from './relationship-graph-resolver.js';
import { proposeKtxRelationshipCandidatesWithLlm } from './relationship-llm-proposal.js';
import {
  createKtxRelationshipProfileCache,
  type KtxRelationshipProfileArtifact,
  type KtxRelationshipReadOnlyExecutor,
  profileKtxRelationshipSchema,
} from './relationship-profiling.js';
import { validateKtxRelationshipDiscoveryCandidates } from './relationship-validation.js';
import { measureKtxUnmatchedJoinRows } from './unmatched-join-rows.js';
import type {
  KtxProgressPort,
  KtxScanConnector,
  KtxScanContext,
  KtxScanEnrichmentSummary,
  KtxScanRelationshipSummary,
  KtxScanWarning,
} from './types.js';

export interface DiscoverKtxRelationshipsInput {
  connectionId: string;
  dialect: KtxSqlDialect | null;
  connector: KtxScanConnector;
  schema: KtxEnrichedSchema;
  context: KtxScanContext;
  settings: KtxScanRelationshipConfig;
  llmRuntime?: KtxLlmRuntimePort | null;
  progress?: KtxProgressPort;
  now?: () => number;
}

export interface DiscoverKtxRelationshipsResult {
  relationshipUpdate: KtxRelationshipUpdate;
  relationships: KtxScanRelationshipSummary;
  profile: KtxRelationshipProfileArtifact;
  resolvedRelationships: KtxResolvedRelationshipDiscoveryCandidate[];
  compositeRelationships: KtxCompositeRelationshipCandidate[];
  statisticalValidation: KtxScanEnrichmentSummary['statisticalValidation'];
  llmRelationshipValidation: KtxScanEnrichmentSummary['llmRelationshipValidation'];
  warnings: KtxScanWarning[];
  partial: { reason: KtxRelationshipDetectionStopReason } | null;
}

function relationshipFromResolved(candidate: KtxResolvedRelationshipDiscoveryCandidate): KtxEnrichedRelationship {
  return {
    id: candidate.id,
    source: 'inferred',
    from: candidate.from,
    to: candidate.to,
    relationshipType: candidate.relationshipType,
    confidence: candidate.fkScore,
    isPrimaryKeyReference: candidate.pkScore >= 0.78,
    ...(candidate.keyFormat ? { keyFormat: candidate.keyFormat } : {}),
  };
}

function relationshipFromComposite(candidate: KtxCompositeRelationshipCandidate): KtxEnrichedRelationship {
  return {
    id: candidate.id,
    source: 'inferred',
    from: {
      tableId: candidate.from.tableId,
      columnIds: candidate.from.columnIds,
      table: candidate.from.table,
      columns: candidate.from.columns,
    },
    to: {
      tableId: candidate.to.tableId,
      columnIds: candidate.to.columnIds,
      table: candidate.to.table,
      columns: candidate.to.columns,
    },
    relationshipType: candidate.relationshipType,
    confidence: candidate.confidence,
    isPrimaryKeyReference: candidate.status === 'accepted',
  };
}

function relationshipId(input: Pick<KtxEnrichedRelationship, 'from' | 'to'>): string {
  return `${input.from.tableId}:(${input.from.columnIds.join(',')})->${input.to.tableId}:(${input.to.columnIds.join(',')})`;
}

function relationshipSummary(
  resolvedRelationships: readonly KtxResolvedRelationshipDiscoveryCandidate[],
): KtxScanRelationshipSummary {
  return {
    accepted: resolvedRelationships.filter((candidate) => candidate.status === 'accepted').length,
    review: resolvedRelationships.filter((candidate) => candidate.status === 'review').length,
    rejected: resolvedRelationships.filter((candidate) => candidate.status === 'rejected').length,
    skipped: 0,
  };
}

function compositeSummary(relationships: readonly KtxCompositeRelationshipCandidate[]): KtxScanRelationshipSummary {
  return {
    accepted: relationships.filter((candidate) => candidate.status === 'accepted').length,
    review: relationships.filter((candidate) => candidate.status === 'review').length,
    rejected: relationships.filter((candidate) => candidate.status === 'rejected').length,
    skipped: 0,
  };
}

async function detectCompositeRelationships(input: {
  connectionId: string;
  dialect: KtxSqlDialect | null;
  schema: KtxEnrichedSchema;
  profile: KtxRelationshipProfileArtifact;
  executor: KtxRelationshipReadOnlyExecutor | null;
  context: DiscoverKtxRelationshipsInput['context'];
  warnings: KtxScanWarning[];
  budget: KtxRelationshipDetectionBudget;
  progress?: KtxProgressPort;
}): Promise<KtxCompositeRelationshipCandidate[]> {
  if (!input.executor || !input.profile.sqlAvailable || !input.dialect) {
    return [];
  }
  const dialect = input.dialect;
  try {
    const compositeDetection = await discoverKtxCompositeRelationships({
      connectionId: input.connectionId,
      dialect,
      schema: input.schema,
      profiles: input.profile,
      executor: input.executor,
      ctx: input.context,
      budget: input.budget,
      ...(input.progress ? { progress: input.progress } : {}),
    });
    for (const warning of compositeDetection.warnings) {
      input.warnings.push({
        code: 'relationship_validation_failed',
        message: warning,
        recoverable: true,
        metadata: { source: 'composite_relationship_detection' },
      });
    }
    return compositeDetection.relationships;
  } catch (error) {
    input.warnings.push({
      code: 'relationship_validation_failed',
      message: `ktx composite relationship detection failed: ${error instanceof Error ? error.message : String(error)}`,
      recoverable: true,
      metadata: { source: 'composite_relationship_detection' },
    });
    return [];
  }
}

function combinedRelationshipSummary(input: {
  formalAccepted: number;
  formalSkipped: number;
  resolvedRelationships: readonly KtxResolvedRelationshipDiscoveryCandidate[];
}): KtxScanRelationshipSummary {
  const graph = relationshipSummary(input.resolvedRelationships);
  return {
    accepted: input.formalAccepted + graph.accepted,
    review: graph.review,
    rejected: graph.rejected,
    skipped: input.formalSkipped,
  };
}

function sqlExecutor(input: DiscoverKtxRelationshipsInput): {
  executor: KtxRelationshipReadOnlyExecutor | null;
  warnings: KtxScanWarning[];
} {
  if (!input.connector.capabilities.readOnlySql) {
    return {
      executor: null,
      warnings: [
        {
          code: 'connector_capability_missing',
          message: 'ktx scan connector cannot run read-only SQL relationship validation',
          recoverable: true,
          metadata: { capability: 'readOnlySql' },
        },
      ],
    };
  }

  if (!input.connector.executeReadOnly) {
    return {
      executor: null,
      warnings: [
        {
          code: 'relationship_validation_failed',
          message: 'ktx scan connector advertises readOnlySql but does not expose executeReadOnly',
          recoverable: true,
          metadata: { capability: 'readOnlySql' },
        },
      ],
    };
  }

  return {
    executor: {
      executeReadOnly: input.connector.executeReadOnly.bind(input.connector),
    },
    warnings: [],
  };
}

export async function discoverKtxRelationships(
  input: DiscoverKtxRelationshipsInput,
): Promise<DiscoverKtxRelationshipsResult> {
  const { executor, warnings } = sqlExecutor(input);
  const budget = createKtxRelationshipDetectionBudget({
    budgetMs: input.settings.detectionBudgetMs,
    ...(input.context.signal ? { signal: input.context.signal } : {}),
    ...(input.now ? { now: input.now } : {}),
  });
  const formalMetadata = collectKtxFormalMetadataRelationships(input.schema);
  const profileCache = createKtxRelationshipProfileCache();
  const profile = await profileKtxRelationshipSchema({
    connectionId: input.connectionId,
    driver: input.connector.driver,
    dialect: input.dialect,
    schema: input.schema,
    executor,
    ctx: input.context,
    profileSampleRows: input.settings.profileSampleRows,
    profileConcurrency: input.settings.profileConcurrency,
    cache: profileCache,
    budget,
    ...(input.progress ? { progress: input.progress } : {}),
  });
  for (const { table, error, skippedColumns } of profile.tables) {
    if (error !== undefined) {
      warnings.push({
        code: 'statistics_failed',
        message: `Could not profile this table, so its joins may be missing: ${error}`,
        table: table.name,
        recoverable: true,
      });
    }
    if (skippedColumns) {
      warnings.push({
        code: 'statistics_failed',
        message: `Could not profile ${skippedColumns.map(({ column }) => column).join(', ')}, so joins on ${skippedColumns.length === 1 ? 'that column' : 'those columns'} may be missing: ${skippedColumns[0].error}`,
        table: table.name,
        recoverable: true,
      });
    }
  }
  const deterministicCandidates: KtxRelationshipDiscoveryCandidate[] = generateKtxRelationshipDiscoveryCandidates(
    input.schema,
    {
      maxCandidatesPerColumn: input.settings.maxCandidatesPerColumn,
      profiles: profile,
    },
  );
  // The LLM proposal is one more unit of relationship work, so it honors the same
  // budget/abort gate as profiling, validation, and composite probing — a stage
  // that already exhausted its budget (or was aborted) must not start a fresh call.
  const llmProposalResult =
    input.settings.llmProposals && !budget.check()
      ? await proposeKtxRelationshipCandidatesWithLlm({
          connectionId: input.connectionId,
          schema: input.schema,
          profile,
          llmRuntime: input.llmRuntime ?? null,
          settings: {
            maxTablesPerBatch: input.settings.maxLlmTablesPerBatch,
          },
        })
      : { candidates: [], warnings: [], llmCalls: 0, summary: 'skipped' as const };
  const candidates = mergeKtxRelationshipDiscoveryCandidates([
    ...deterministicCandidates,
    ...llmProposalResult.candidates,
  ]).filter((candidate) => !formalMetadata.isDeclared(candidate));
  warnings.push(...llmProposalResult.warnings);
  const validated = await validateKtxRelationshipDiscoveryCandidates({
    connectionId: input.connectionId,
    dialect: input.dialect,
    candidates,
    profiles: profile,
    executor,
    ctx: input.context,
    tableCount: input.schema.tables.length,
    settings: {
      acceptThreshold: input.settings.acceptThreshold,
      reviewThreshold: input.settings.reviewThreshold,
      maxDistinctSourceValues: input.settings.profileSampleRows,
      concurrency: input.settings.validationConcurrency,
      validationBudget: input.settings.validationBudget,
    },
    budget,
    ...(input.progress ? { progress: input.progress } : {}),
  });
  const graph = resolveKtxRelationshipGraph({
    schema: input.schema,
    profiles: profile,
    candidates: validated,
    settings: {
      acceptThreshold: input.settings.acceptThreshold,
      reviewThreshold: input.settings.reviewThreshold,
      validationRequiredForManifest: input.settings.validationRequiredForManifest,
    },
  });
  const detectedComposites = await detectCompositeRelationships({
    connectionId: input.connectionId,
    dialect: input.dialect,
    schema: input.schema,
    profile,
    executor,
    context: input.context,
    warnings,
    budget,
    ...(input.progress ? { progress: input.progress } : {}),
  });
  const compositeRelationships = detectedComposites.filter((candidate) => !formalMetadata.isDeclared(candidate));
  const joinStopReason = budget.stopReason();
  if (executor && input.dialect) {
    // Last, so that a scan short on time finds joins first.
    const valueWarnings = await listKtxDistinctValues({
      dialect: input.dialect,
      schema: input.schema,
      profile,
      executor,
      ctx: input.context,
      concurrency: input.settings.profileConcurrency,
      budget,
      ...(input.progress ? { progress: input.progress } : {}),
    });
    warnings.push(...valueWarnings);
  }
  const inferredAccepted = graph.relationships
    .filter((candidate) => candidate.status === 'accepted')
    .map(relationshipFromResolved);
  const compositeAccepted = compositeRelationships
    .filter((candidate) => candidate.status === 'accepted')
    .map(relationshipFromComposite);
  const relationshipsForAcceptance = formalMetadata.accepted.concat(inferredAccepted, compositeAccepted);
  const acceptedById = new Map(relationshipsForAcceptance.map((relationship) => [relationship.id, relationship]));
  let accepted = Array.from(acceptedById.values()).sort((left, right) =>
    relationshipId(left).localeCompare(relationshipId(right)),
  );
  if (executor && input.dialect) {
    const measured = await measureKtxUnmatchedJoinRows({
      connectionId: input.connectionId,
      dialect: input.dialect,
      relationships: accepted,
      profile,
      executor,
      ctx: input.context,
      concurrency: input.settings.validationConcurrency,
      budget,
      ...(input.progress ? { progress: input.progress } : {}),
    });
    accepted = measured.relationships;
    warnings.push(...measured.warnings);
  }
  const rejected = graph.relationships
    .filter((candidate) => candidate.status === 'rejected')
    .map(relationshipFromResolved);
  const combined = combinedRelationshipSummary({
    formalAccepted: formalMetadata.accepted.length,
    formalSkipped: formalMetadata.skipped.length,
    resolvedRelationships: graph.relationships,
  });
  const compositeCounts = compositeSummary(compositeRelationships);
  const stopReason = joinStopReason ?? (input.context.signal?.aborted ? 'aborted' : null);

  return {
    relationshipUpdate: {
      connectionId: input.connectionId,
      accepted,
      rejected,
      skipped: formalMetadata.skipped,
    },
    relationships: {
      accepted: combined.accepted + compositeCounts.accepted,
      review: combined.review + compositeCounts.review,
      rejected: combined.rejected + compositeCounts.rejected,
      skipped: combined.skipped,
    },
    profile,
    resolvedRelationships: graph.relationships,
    compositeRelationships,
    // A budget/abort stop means profiling did not finish, so report it as not
    // completed even though the SQL capability was available.
    statisticalValidation: profile.sqlAvailable && !stopReason ? 'completed' : 'skipped',
    llmRelationshipValidation: llmProposalResult.summary,
    warnings,
    partial: stopReason ? { reason: stopReason } : null,
  };
}
