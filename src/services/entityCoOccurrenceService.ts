/**
 * Entity Co-occurrence Service
 * 
 * Handles queries that require ALL specified entities to co-occur in documents.
 * Addresses the gap where "find documents with X, Y, and Z" incorrectly returns
 * documents with ANY of the entities instead of ALL.
 */

import { SearchResult } from '../services/searchService';
import { QuerySpec } from '../types/queryTransformation';
import logger from '../utils/logger';

/**
 * Filter search results to only include documents where ALL entities co-occur
 * 
 * @param chunks - Search results from OpenSearch
 * @param requiredEntities - Entities that must ALL be present
 * @returns Filtered chunks where all entities co-occur
 */
export function filterByEntityCoOccurrence(
    chunks: SearchResult[],
    requiredEntities: string[]
): SearchResult[] {
    if (requiredEntities.length === 0) {
        return chunks;
    }

    logger.info('🔍 Filtering by entity co-occurrence:', {
        totalChunks: chunks.length,
        requiredEntities,
        entityCount: requiredEntities.length
    });

    // Group chunks by document
    const documentChunks = new Map<string, SearchResult[]>();
    for (const chunk of chunks) {
        if (!chunk.doc_id) continue;

        if (!documentChunks.has(chunk.doc_id)) {
            documentChunks.set(chunk.doc_id, []);
        }
        documentChunks.get(chunk.doc_id)!.push(chunk);
    }

    logger.debug('📄 Grouped chunks by document:', {
        uniqueDocuments: documentChunks.size
    });

    // Filter documents where ALL entities are present
    const filteredChunks: SearchResult[] = [];

    for (const [docId, docChunks] of documentChunks.entries()) {
        // Combine all text from this document
        const documentText = docChunks.map(c => c.text || '').join(' ').toLowerCase();

        // Check if ALL required entities are present
        const allEntitiesPresent = requiredEntities.every(entity => {
            const entityLower = entity.toLowerCase();
            return documentText.includes(entityLower);
        });

        if (allEntitiesPresent) {
            filteredChunks.push(...docChunks);
            logger.debug(`✅ Document ${docId} contains all entities:`, {
                docId: docId.substring(0, 50),
                chunkCount: docChunks.length
            });
        } else {
            // Log which entities are missing for debugging
            const missingEntities = requiredEntities.filter(entity => {
                const entityLower = entity.toLowerCase();
                return !documentText.includes(entityLower);
            });

            logger.debug(`❌ Document ${docId} missing entities:`, {
                docId: docId.substring(0, 50),
                missingEntities
            });
        }
    }

    logger.info('✅ Entity co-occurrence filtering complete:', {
        originalChunks: chunks.length,
        filteredChunks: filteredChunks.length,
        reductionPercent: ((chunks.length - filteredChunks.length) / chunks.length * 100).toFixed(1),
        documentsWithAllEntities: new Set(filteredChunks.map(c => c.doc_id)).size,
        documentsChecked: documentChunks.size
    });

    return filteredChunks;
}

/**
 * Check if query requires entity co-occurrence filtering
 * 
 * @param query - User query
 * @param querySpec - Query specification
 * @returns True if all entities must co-occur
 */
export function requiresEntityCoOccurrence(
    query: string,
    querySpec?: QuerySpec
): boolean {
    const lowerQuery = query.toLowerCase();

    // Pattern 1: Explicit "all X" patterns
    const explicitAllPatterns = [
        /\ball\s+(three|four|five|\d+)\s+(people|persons|entities|companies|parties)/i,
        /\bfiles?.*mention.*all\s+of/i,
        /\bdocuments?.*with.*all\s+of/i
    ];

    if (explicitAllPatterns.some(pattern => pattern.test(query))) {
        logger.info('🎯 Entity co-occurrence required: Explicit "all" pattern detected');
        return true;
    }

    // Pattern 2: Multiple entities with "and" (3+ entities)
    if (querySpec?.parties && querySpec.parties.length >= 3) {
        // Check if query uses "and" to connect entities (not "or")
        const hasAndPattern = /\band\b/i.test(query);
        const hasOrPattern = /\bor\b/i.test(query);

        if (hasAndPattern && !hasOrPattern) {
            logger.info('🎯 Entity co-occurrence required: 3+ entities with "and"');
            return true;
        }
    }

    // Pattern 3: "Documents that mention X, Y, and Z"
    const listPattern = /documents?.*(?:mention|reference|include).*,.*,.*and\b/i;
    if (listPattern.test(query)) {
        logger.info('🎯 Entity co-occurrence required: List pattern with "and"');
        return true;
    }

    // Pattern 4: Specific co-occurrence indicators
    const coOccurrenceIndicators = [
        /\btogether\b/i,
        /\ball.*present\b/i,
        /\bco-occur/i,
        /\bin the same\b/i
    ];

    if (coOccurrenceIndicators.some(pattern => pattern.test(query))) {
        logger.info('🎯 Entity co-occurrence required: Co-occurrence indicator detected');
        return true;
    }

    return false;
}

/**
 * Build entity co-occurrence query for OpenSearch
 * 
 * Modifies QuerySpec to use must clauses instead of should clauses
 * for entity co-occurrence queries.
 * 
 * @param querySpec - Original query spec
 * @returns Modified query spec with must clauses
 */
export function buildCoOccurrenceQuerySpec(querySpec: QuerySpec): QuerySpec {
    const modifiedSpec = { ...querySpec };

    // Set flags for must clauses
    if (!modifiedSpec.retrievalCharacteristics) {
        modifiedSpec.retrievalCharacteristics = {
            requiresExhaustiveRetrieval: false,
            needsStructuredOutput: false,
            deterministicSort: false,
            disableQueryExpansion: false
        };
    }

    // Force parties into must clause (not should)
    modifiedSpec.retrievalCharacteristics.partiesInMust = true;
    modifiedSpec.retrievalCharacteristics.useShouldClause = false;

    logger.info('✅ Built co-occurrence query spec:', {
        partiesInMust: true,
        useShouldClause: false,
        partyCount: querySpec.parties?.length || 0
    });

    return modifiedSpec;
}

/**
 * Post-process search results with entity co-occurrence filter
 * 
 * This is a convenience function that combines detection and filtering.
 * 
 * @param query - User query
 * @param querySpec - Query specification
 * @param chunks - Search results
 * @returns Filtered chunks if co-occurrence required, otherwise original chunks
 */
export function applyEntityCoOccurrenceFilter(
    query: string,
    querySpec: QuerySpec,
    chunks: SearchResult[]
): SearchResult[] {
    if (!requiresEntityCoOccurrence(query, querySpec)) {
        return chunks;
    }

    const requiredEntities = querySpec.parties || [];
    if (requiredEntities.length === 0) {
        logger.warn('⚠️ Entity co-occurrence required but no parties in QuerySpec');
        return chunks;
    }

    return filterByEntityCoOccurrence(chunks, requiredEntities);
}
