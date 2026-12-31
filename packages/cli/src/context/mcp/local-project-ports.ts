import type { KtxSqlQueryExecutorPort } from '../../context/connections/query-executor.js';
import { KtxExpectedError, KtxQueryError, isNativeProgrammingFault } from '../../errors.js';
import { isDatabaseDriver, normalizeConnectionDriver } from '../../connection-drivers.js';
import { sqlDialectNotes } from '../../context/sql-analysis/dialect-notes.js';
import { executeProjectRawSql } from '../../context/connections/project-sql-executor.js';
import { FEDERATED_CONNECTION_ID, federatedConnectionListing } from '../../context/connections/federation.js';
import { projectAllowsRawSql, restrictedFederatedMemberIds } from '../../context/connections/query-policy.js';
import {
  type LocalConnectionInfo,
  localConnectionInfoFromConfig,
} from '../../context/connections/local-warehouse-descriptor.js';
import type { KtxEmbeddingPort } from '../../context/core/embedding.js';
import { KtxDaemonComputeError, type KtxSemanticLayerComputePort } from '../../context/daemon/semantic-layer-compute.js';
import type { KtxLocalProject } from '../../context/project/project.js';
import { createKtxEntityDetailsService } from '../../context/scan/entity-details.js';
import type { LocalScanMcpOptions } from '../../context/scan/local-scan.js';
import { createKtxDiscoverDataService } from '../../context/search/discover.js';
import { sqlAnalysisDialectForDriver } from '../../context/sql-analysis/dialect.js';
import type { SqlAnalysisPort } from '../../context/sql-analysis/ports.js';
import { compileLocalSlQuery } from '../../context/sl/local-query.js';
import { createKtxDictionarySearchService } from '../../context/sl/dictionary-search.js';
import { readLocalSlSource } from '../../context/sl/local-sl.js';
import { assertSafeConnectionId } from '../../context/sl/source-files.js';
import { resolveConfiguredConnection } from '../../context/connections/resolve-connection.js';
import { assertConfiguredConnectionId } from '../../context/connections/configured-connections.js';
import { readLocalKnowledgePage, searchLocalKnowledgePages } from '../wiki/local-knowledge.js';
import type { KtxMcpContextPorts, KtxMcpProgressCallback, KtxSqlExecutionResponse } from './types.js';

interface CreateLocalProjectMcpContextPortsOptions {
  semanticLayerCompute?: KtxSemanticLayerComputePort;
  queryExecutor?: KtxSqlQueryExecutorPort;
  sqlAnalysis?: SqlAnalysisPort;
  localScan?: LocalScanMcpOptions;
  embeddingService: KtxEmbeddingPort | null;
}

/**
 * Reclassify a query-path failure. Warehouse/driver rejections and daemon
 * input-rejections are caller-driven outcomes (KtxQueryError, kept out of Error
 * Tracking while preserving the underlying diagnostics); native JS faults, daemon
 * crashes, and already-expected errors propagate unchanged so genuine ktx bugs
 * still reach Error Tracking.
 */
function throwClassifiedQueryError(error: unknown): never {
  if (error instanceof KtxDaemonComputeError) {
    if (error.inputRejected) {
      throw new KtxQueryError(error.detail, { cause: error });
    }
    throw error;
  }
  if (isNativeProgrammingFault(error) || error instanceof KtxExpectedError) {
    throw error;
  }
  throw new KtxQueryError(error instanceof Error ? error.message : String(error), { cause: error });
}

async function executeValidatedReadOnlySql(
  project: KtxLocalProject,
  options: CreateLocalProjectMcpContextPortsOptions,
  input: { connectionId: string; sql: string; maxRows: number },
  onProgress?: KtxMcpProgressCallback,
): Promise<KtxSqlExecutionResponse> {
  if (!options.sqlAnalysis) {
    throw new Error('sql_execution requires parser-backed SQL validation.');
  }
  const createConnector = options.localScan?.createConnector;
  if (!createConnector) {
    throw new Error('sql_execution requires a local scan connector factory.');
  }

  const result = await executeProjectRawSql({
    project,
    connectionId: input.connectionId,
    sql: input.sql,
    maxRows: input.maxRows,
    sqlAnalysis: options.sqlAnalysis,
    createConnector,
    runId: 'mcp-sql-execution',
    onProgress,
  });
  return {
    headers: result.headers,
    ...(result.headerTypes ? { headerTypes: result.headerTypes } : {}),
    rows: result.rows,
    rowCount: result.rowCount ?? result.rows.length,
  };
}

/** @internal Resolves a connection's dialect SQL notes; throws KtxExpectedError for an unknown or non-SQL-warehouse connection. */
export function resolveDialectNotesForConnection(
  project: Pick<KtxLocalProject, 'config' | 'projectDir'>,
  requestedId: string,
): { connectionId: string; dialect: string; notes: string } {
  if (requestedId === FEDERATED_CONNECTION_ID) {
    const federated = federatedConnectionListing(project.config.connections, project.projectDir);
    if (!federated) {
      throw new KtxExpectedError(
        `Connection "${FEDERATED_CONNECTION_ID}" exists only when ktx.yaml has at least two databases that DuckDB can attach.`,
      );
    }
    const dialect = sqlAnalysisDialectForDriver(federated.driver);
    // Member databases are attached under their connection ids, so the generic duckdb table-name advice needs the hint.
    return { connectionId: federated.id, dialect, notes: `${federated.hint}\n\n${sqlDialectNotes(dialect)}` };
  }
  const connectionId = assertSafeConnectionId(requestedId);
  const connection = resolveConfiguredConnection(project.config, connectionId);
  const driver = normalizeConnectionDriver(connection);
  if (!isDatabaseDriver(driver)) {
    throw new KtxExpectedError(
      `Connection "${connectionId}" uses the "${driver}" context source, not a SQL warehouse; sql_dialect_notes applies only to SQL database connections.`,
    );
  }
  const dialect = sqlAnalysisDialectForDriver(driver);
  return { connectionId, dialect, notes: sqlDialectNotes(dialect) };
}

export function createLocalProjectMcpContextPorts(
  project: KtxLocalProject,
  options: CreateLocalProjectMcpContextPortsOptions,
): KtxMcpContextPorts {
  const embeddingService = options.embeddingService;
  const ports: KtxMcpContextPorts = {
    connections: {
      async list() {
        const configured = Object.entries(project.config.connections)
          .map(([id, config]) => localConnectionInfoFromConfig(id, config))
          .filter((connection): connection is LocalConnectionInfo => connection !== null)
          .sort((a, b) => a.id.localeCompare(b.id));
        const federated = federatedConnectionListing(project.config.connections, project.projectDir);
        if (federated) {
          const restricted = restrictedFederatedMemberIds(project.config, project.projectDir);
          configured.push({
            id: federated.id,
            name: federated.id,
            connectionType: 'DUCKDB',
            members: federated.members,
            hint:
              restricted.length > 0
                ? `Federated SQL is disabled: member connection(s) ${restricted.join(', ')} have query_policy: semantic-layer-only.`
                : federated.hint,
            ...(restricted.length > 0 ? { queryPolicy: 'semantic-layer-only' as const } : {}),
          });
        }
        return configured;
      },
    },
    knowledge: {
      async search(input) {
        const connectionId =
          input.connectionId === undefined
            ? undefined
            : assertConfiguredConnectionId(project.config.connections, input.connectionId);
        const results = await searchLocalKnowledgePages(project, {
          query: input.query,
          userId: input.userId,
          limit: input.limit,
          embeddingService,
          ...(connectionId !== undefined ? { connectionId } : {}),
        });
        return {
          results: results.slice(0, input.limit).map((result) => ({
            key: result.key,
            path: result.path,
            scope: result.scope,
            summary: result.summary,
            score: result.score,
            matchReasons: result.matchReasons,
            lanes: result.lanes,
          })),
          totalFound: results.length,
        };
      },
      async read(input) {
        const page = await readLocalKnowledgePage(project, {
          key: input.key,
          userId: input.userId,
        });
        return page
          ? {
              key: page.key,
              scope: page.scope,
              summary: page.summary,
              content: page.content,
              tags: page.tags,
              refs: page.refs,
              slRefs: page.slRefs,
            }
          : null;
      },
    },
    semanticLayer: {
      async readSource(input) {
        const source = await readLocalSlSource(project, {
          connectionId: input.connectionId,
          sourceName: input.sourceName,
        });
        return source ? { sourceName: source.name, yaml: source.yaml } : null;
      },
      async query(input, executionOptions) {
        if (!options.semanticLayerCompute) {
          throw new Error('sl_query requires a semantic-layer query adapter.');
        }
        try {
          return await compileLocalSlQuery(project, {
            connectionId: input.connectionId,
            query: input.query,
            compute: options.semanticLayerCompute,
            execute: Boolean(options.queryExecutor),
            maxRows: input.query.limit,
            queryExecutor: options.queryExecutor,
            sqlAnalysis: options.sqlAnalysis,
            onProgress: executionOptions?.onProgress,
          });
        } catch (error) {
          throwClassifiedQueryError(error);
        }
      },
    },
    entityDetails: {
      async read(input) {
        return createKtxEntityDetailsService(project).read(input);
      },
    },
    dictionarySearch: {
      async search(input) {
        return createKtxDictionarySearchService(project).search(input);
      },
    },
    discover: {
      async search(input) {
        return createKtxDiscoverDataService(project, { userId: 'local', embeddingService }).search(input);
      },
    },
    dialectNotes: {
      async read(input) {
        return resolveDialectNotesForConnection(project, input.connectionId);
      },
    },
  };

  // Register sql_execution only when some connection can accept raw SQL; in
  // mixed projects the tool stays and executeProjectRawSql rejects restricted
  // connection ids at request time.
  if (options.sqlAnalysis && options.localScan?.createConnector && projectAllowsRawSql(project.config)) {
    ports.sqlExecution = {
      async execute(input, executionOptions) {
        return executeValidatedReadOnlySql(project, options, input, executionOptions?.onProgress);
      },
    };
  }

  return ports;
}
