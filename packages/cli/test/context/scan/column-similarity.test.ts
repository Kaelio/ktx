import { describe, expect, it } from 'vitest';
import { buildDefaultKtxProjectConfig } from '../../../src/context/project/config.js';
import { columnEmbeddingsArtifact } from '../../../src/context/scan/column-similarity.js';

describe('columnEmbeddingsArtifact', () => {
  function llmProjectWithIngestEmbeddings() {
    const config = buildDefaultKtxProjectConfig();
    config.ingest.embeddings = { backend: 'openai', model: 'text-embedding-3-small', dimensions: 1536 };
    config.scan.enrichment.mode = 'llm';
    return config;
  }

  it('labels column vectors with the ingest.embeddings model so a search embedding matches them', () => {
    const artifact = columnEmbeddingsArtifact(llmProjectWithIngestEmbeddings(), []);
    expect(artifact.model).toEqual({ backend: 'openai', model: 'text-embedding-3-small', dimensions: 1536 });
  });

  it('records no model when enrichment mode is not llm', () => {
    const config = llmProjectWithIngestEmbeddings();
    config.scan.enrichment.mode = 'none';
    expect(columnEmbeddingsArtifact(config, []).model).toBeNull();
  });

  it('records no model when no embedding backend is configured', () => {
    const config = buildDefaultKtxProjectConfig();
    config.scan.enrichment.mode = 'llm';
    expect(columnEmbeddingsArtifact(config, []).model).toBeNull();
  });
});
