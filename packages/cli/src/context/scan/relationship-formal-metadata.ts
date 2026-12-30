import type {
  KtxEnrichedRelationship,
  KtxEnrichedSchema,
  KtxEnrichedTable,
  KtxRelationshipEndpoint,
  KtxSkippedRelationship,
} from './enrichment-types.js';

export interface KtxFormalMetadataRelationshipCollection {
  accepted: KtxEnrichedRelationship[];
  skipped: KtxSkippedRelationship[];
  /** True for a join on some or all of the columns that a declared key already pairs up. */
  isDeclared(join: Pick<KtxEnrichedRelationship, 'from' | 'to'>): boolean;
}

function columnPairs({ from, to }: Pick<KtxEnrichedRelationship, 'from' | 'to'>): string[] {
  return from.columnIds.map((columnId, index) => JSON.stringify([columnId, to.columnIds[index]].sort()));
}

function endpointColumnsExist(table: KtxEnrichedTable | undefined, endpoint: KtxRelationshipEndpoint): boolean {
  return (
    table !== undefined &&
    endpoint.columnIds.every((id, index) =>
      table.columns.some((column) => column.id === id && column.name === endpoint.columns[index]),
    )
  );
}

function relationshipEndpointExists(schema: KtxEnrichedSchema, relationship: KtxEnrichedRelationship): boolean {
  const fromTable = schema.tables.find((table) => table.id === relationship.from.tableId && table.enabled);
  const toTable = schema.tables.find((table) => table.id === relationship.to.tableId && table.enabled);
  return endpointColumnsExist(fromTable, relationship.from) && endpointColumnsExist(toTable, relationship.to);
}

export function collectKtxFormalMetadataRelationships(
  schema: KtxEnrichedSchema,
): KtxFormalMetadataRelationshipCollection {
  const accepted: KtxEnrichedRelationship[] = [];
  const skipped: KtxSkippedRelationship[] = [];
  const acceptedIds = new Set<string>();

  for (const relationship of schema.relationships) {
    if (relationship.source !== 'formal') {
      continue;
    }
    if (acceptedIds.has(relationship.id)) {
      skipped.push({
        relationshipId: relationship.id,
        reason: 'formal_metadata_duplicate',
      });
      continue;
    }
    if (!relationshipEndpointExists(schema, relationship)) {
      skipped.push({
        relationshipId: relationship.id,
        reason: 'formal_metadata_endpoint_not_found',
      });
      continue;
    }

    acceptedIds.add(relationship.id);
    accepted.push({
      ...relationship,
      source: 'formal',
      confidence: 1,
      isPrimaryKeyReference: true,
    });
  }

  const declaredPairs = accepted.map((relationship) => new Set(columnPairs(relationship)));
  return {
    accepted: accepted.sort((left, right) => left.id.localeCompare(right.id)),
    skipped,
    isDeclared: (join) => {
      const pairs = columnPairs(join);
      return declaredPairs.some((declared) => pairs.every((pair) => declared.has(pair)));
    },
  };
}
