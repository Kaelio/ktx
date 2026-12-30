import Database from 'better-sqlite3';
import type { KtxProjectConfig, KtxProjectEmbeddingConfig } from '../project/config.js';
import { ktxLocalStateDbPath } from '../project/local-state-db.js';
import type { KtxLocalProject } from '../project/project.js';
import type { KtxEmbeddingUpdate } from './enrichment-types.js';

type EmbeddingModel = Pick<KtxProjectEmbeddingConfig, 'backend' | 'model' | 'dimensions'>;

/** Content of a scan's `embeddings.json`. The model is null for vectors that no configured model made. */
export interface KtxColumnEmbeddingsArtifact {
  model: EmbeddingModel | null;
  columns: KtxEmbeddingUpdate[];
}

export function columnEmbeddingsArtifact(
  config: KtxProjectConfig,
  columns: KtxEmbeddingUpdate[],
): KtxColumnEmbeddingsArtifact {
  const embeddings = config.ingest.embeddings;
  const configured = config.scan.enrichment.mode === 'llm' && embeddings.backend !== 'none';
  return { model: configured ? embeddingModel(embeddings) : null, columns };
}

function embeddingModel({ backend, model, dimensions }: EmbeddingModel): EmbeddingModel {
  return { backend, model, dimensions };
}

function normalized(vector: readonly number[]): Float32Array {
  const norm = Math.hypot(...vector) || 1;
  return Float32Array.from(vector, (value) => value / norm);
}

/**
 * Copies a scan run's column vectors into the local index and returns the model that made them.
 * The file is far too large to parse per search, and a later run can rewrite it in place.
 */
async function indexColumnEmbeddings(
  db: Database.Database,
  project: KtxLocalProject,
  scan: { connectionId: string; runId: string; artifactPath: string },
): Promise<string> {
  db.exec(`
    CREATE TABLE IF NOT EXISTS local_column_embedding_scans (
      connection_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      model TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS local_column_embeddings (
      connection_id TEXT NOT NULL,
      column_id TEXT NOT NULL,
      embedding BLOB NOT NULL,
      PRIMARY KEY (connection_id, column_id)
    );
  `);
  const indexed = db
    .prepare('SELECT run_id, model FROM local_column_embedding_scans WHERE connection_id = ?')
    .get(scan.connectionId) as { run_id: string; model: string } | undefined;
  if (indexed?.run_id === scan.runId) {
    return indexed.model;
  }
  const artifact = JSON.parse((await project.fileStore.readFile(scan.artifactPath)).content) as
    | KtxColumnEmbeddingsArtifact
    | KtxEmbeddingUpdate[];
  // Scans before the model was recorded wrote a bare list; their vectors can't be trusted to match the query's.
  const { model, columns } = Array.isArray(artifact) ? { model: null, columns: [] } : artifact;
  const modelKey = JSON.stringify(model);
  const insert = db.prepare('INSERT OR REPLACE INTO local_column_embeddings VALUES (?, ?, ?)');
  db.transaction(() => {
    db.prepare('DELETE FROM local_column_embeddings WHERE connection_id = ?').run(scan.connectionId);
    for (const { columnId, embedding } of columns) {
      insert.run(scan.connectionId, columnId, Buffer.from(normalized(embedding).buffer));
    }
    db.prepare('INSERT OR REPLACE INTO local_column_embedding_scans VALUES (?, ?, ?)').run(
      scan.connectionId,
      scan.runId,
      modelKey,
    );
  })();
  return modelKey;
}

/** Cosine similarity of each scanned column to the query by column id, when the same model embeds both. */
export async function scannedColumnSimilarities(
  project: KtxLocalProject,
  input: { connectionId: string; runId: string; artifactPath: string; queryEmbedding: readonly number[] },
): Promise<Map<string, number>> {
  if (project.config.storage.search !== 'sqlite-fts5') {
    return new Map();
  }
  const db = new Database(ktxLocalStateDbPath(project));
  try {
    db.pragma('journal_mode = WAL');
    const model = await indexColumnEmbeddings(db, project, input);
    if (model !== JSON.stringify(embeddingModel(project.config.ingest.embeddings))) {
      return new Map();
    }
    const query = normalized(input.queryEmbedding);
    const similarities = new Map<string, number>();
    const rows = db
      .prepare('SELECT column_id, embedding FROM local_column_embeddings WHERE connection_id = ?')
      .iterate(input.connectionId) as IterableIterator<{ column_id: string; embedding: Buffer }>;
    for (const row of rows) {
      const vector = new Float32Array(new Uint8Array(row.embedding).buffer);
      if (vector.length === query.length) {
        let similarity = 0;
        for (let index = 0; index < vector.length; index += 1) {
          similarity += vector[index]! * query[index]!;
        }
        similarities.set(row.column_id, similarity);
      }
    }
    return similarities;
  } finally {
    db.close();
  }
}
