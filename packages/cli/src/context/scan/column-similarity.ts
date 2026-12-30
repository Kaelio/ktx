import Database from 'better-sqlite3';
import { ktxLocalStateDbPath } from '../project/local-state-db.js';
import type { KtxLocalProject } from '../project/project.js';
import type { KtxEmbeddingUpdate } from './enrichment-types.js';

/** Vectors compare only when the scan embedded its columns with the model that embeds queries. */
function sameEmbeddingModel(project: KtxLocalProject): boolean {
  const { mode, embeddings: scan } = project.config.scan.enrichment;
  const query = project.config.ingest.embeddings;
  return (
    mode === 'llm' &&
    scan !== undefined &&
    scan.backend === query.backend &&
    scan.model === query.model &&
    scan.dimensions === query.dimensions
  );
}

function normalized(vector: readonly number[]): Float32Array {
  const norm = Math.hypot(...vector) || 1;
  return Float32Array.from(vector, (value) => value / norm);
}

/** Copies a scan's column vectors into the local index, once per scan: the file is far too large to parse per search. */
async function indexColumnEmbeddings(
  db: Database.Database,
  project: KtxLocalProject,
  connectionId: string,
  artifactPath: string,
): Promise<void> {
  db.exec(`
    CREATE TABLE IF NOT EXISTS local_column_embeddings (
      connection_id TEXT NOT NULL,
      artifact_path TEXT NOT NULL,
      column_id TEXT NOT NULL,
      embedding BLOB NOT NULL,
      PRIMARY KEY (connection_id, column_id)
    )
  `);
  const indexed = db
    .prepare('SELECT artifact_path FROM local_column_embeddings WHERE connection_id = ? LIMIT 1')
    .pluck()
    .get(connectionId);
  if (indexed === artifactPath) {
    return;
  }
  const updates = JSON.parse((await project.fileStore.readFile(artifactPath)).content) as KtxEmbeddingUpdate[];
  const insert = db.prepare('INSERT OR REPLACE INTO local_column_embeddings VALUES (?, ?, ?, ?)');
  db.transaction(() => {
    db.prepare('DELETE FROM local_column_embeddings WHERE connection_id = ?').run(connectionId);
    for (const { columnId, embedding } of updates) {
      insert.run(connectionId, artifactPath, columnId, Buffer.from(normalized(embedding).buffer));
    }
  })();
}

/** Cosine similarity of each scanned column to the query, by the column id of the scan's `embeddings.json`. */
export async function scannedColumnSimilarities(
  project: KtxLocalProject,
  input: { connectionId: string; artifactPath: string; queryEmbedding: readonly number[] },
): Promise<Map<string, number>> {
  if (project.config.storage.search !== 'sqlite-fts5' || !sameEmbeddingModel(project)) {
    return new Map();
  }
  const db = new Database(ktxLocalStateDbPath(project));
  try {
    db.pragma('journal_mode = WAL');
    await indexColumnEmbeddings(db, project, input.connectionId, input.artifactPath);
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
