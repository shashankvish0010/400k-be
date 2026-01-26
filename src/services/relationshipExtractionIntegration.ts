/**
 * Relationship Extraction Integration Service
 * 
 * Integrates the relationshipGraphModule into the query processing pipeline.
 * Handles relationship extraction for queries that require entity relationship analysis.
 */

import { SearchResult } from '../services/searchService';
import { ExtractionSchema } from '../types/extractionSchema';
import { buildRelationshipGraph, formatRelationshipGraph, needsRelationshipAnalysis, RelationshipGraph } from '../modules/relationshipGraphModule';
import logger from '../utils/logger';

/**
 * Execute relationship extraction based on extraction schema
 * 
 * @param chunks - Retrieved document chunks
 * @param schema - Extraction schema with relationship specification
 * @param query - Original user query
 * @returns Formatted relationship analysis
 */
export async function executeRelationshipExtraction(
    chunks: SearchResult[],
    schema: ExtractionSchema,
    query: string
): Promise<{
    graph: RelationshipGraph;
    formattedOutput: string;
    confidence: number;
}> {
    logger.info('🔗 Executing relationship extraction:', {
        chunkCount: chunks.length,
        hasRelationshipSpec: !!schema.relationshipExtraction
    });

    // Build relationship graph from chunks
    const graph = buildRelationshipGraph(chunks);

    logger.info('✅ Relationship graph built:', {
        entities: graph.entities.length,
        relationships: graph.relationships.length,
        clusters: graph.clusters.length
    });

    // Determine focus entity from query or schema
    const focusEntity = determineFocusEntity(query, schema, graph);

    // Format output
    const formattedOutput = formatRelationshipGraph(graph, focusEntity || undefined);

    // Calculate confidence based on entity and relationship extraction
    const confidence = calculateRelationshipConfidence(graph, chunks.length);

    logger.info('✅ Relationship extraction complete:', {
        formattedOutputLength: formattedOutput.length,
        confidence
    });

    return {
        graph,
        formattedOutput,
        confidence
    };
}

/**
 * Determine focus entity for relationship analysis
 */
function determineFocusEntity(
    query: string,
    schema: ExtractionSchema,
    graph: RelationshipGraph
): string | null {
    // Try to find entity from relationship spec
    if (schema.relationshipExtraction?.relationships && schema.relationshipExtraction.relationships.length > 0) {
        const firstRel = schema.relationshipExtraction.relationships[0];
        // Return entity1 as focus
        return firstRel.entity1Type;
    }

    // Try to extract from query
    const lowerQuery = query.toLowerCase();

    // Look for possessive patterns ("X's involvement", "tell me about X")
    const possessiveMatch = query.match(/\b(\w+(?:\s+\w+)?)'s\s+\w+/i);
    if (possessiveMatch) {
        return possessiveMatch[1];
    }

    // Look for "about X" pattern
    const aboutMatch = query.match(/\babout\s+(\w+(?:\s+\w+)?)/i);
    if (aboutMatch) {
        return aboutMatch[1];
    }

    // Find most mentioned entity in graph
    if (graph.entities.length > 0) {
        const entityMentions = graph.entities.map(entity => ({
            entity,
            mentions: graph.relationships.filter(rel =>
                rel.from.id === entity.id || rel.to.id === entity.id
            ).length
        }));

        entityMentions.sort((a, b) => b.mentions - a.mentions);
        return entityMentions[0].entity.name;
    }

    return null;
}

/**
 * Calculate confidence for relationship extraction
 */
function calculateRelationshipConfidence(graph: RelationshipGraph, chunkCount: number): number {
    let confidence = 0.5;  // Base confidence

    // More entities found = higher confidence
    if (graph.entities.length > 0) {
        confidence += Math.min(0.2, graph.entities.length * 0.05);
    }

    // More relationships found = higher confidence
    if (graph.relationships.length > 0) {
        confidence += Math.min(0.2, graph.relationships.length * 0.05);
    }

    // Higher average relationship confidence = higher overall confidence
    if (graph.relationships.length > 0) {
        const avgRelConfidence = graph.relationships.reduce((sum, rel) => sum + rel.confidence, 0) / graph.relationships.length;
        confidence += avgRelConfidence * 0.1;
    }

    // More chunks processed = slightly lower confidence (more noise)
    if (chunkCount > 100) {
        confidence -= 0.1;
    }

    return Math.max(0.3, Math.min(0.95, confidence));
}

/**
 * Check if query requires relationship extraction
 * 
 * @param query - User query
 * @param schema - Extraction schema (if available)
 * @returns True if relationship extraction is needed
 */
export function requiresRelationshipExtraction(
    query: string,
    schema?: ExtractionSchema
): boolean {
    // Check extraction schema first
    if (schema?.extractionType === 'relationship_extraction') {
        return true;
    }

    // Fall back to pattern matching
    return needsRelationshipAnalysis(query);
}

/**
 * Enhance response with relationship analysis
 * 
 * @param baseResponse - Base response from RAG
 * @param graph - Relationship graph
 * @param query - Original query
 * @returns Enhanced response with relationship information
 */
export function enhanceResponseWithRelationships(
    baseResponse: string,
    graph: RelationshipGraph,
    query: string
): string {
    // If response already includes relationship information, return as-is
    if (baseResponse.includes('Relationship Analysis') || baseResponse.includes('Entities:')) {
        return baseResponse;
    }

    // Determine focus entity
    const focusEntity = determineFocusEntity(query, {
        needed: true,
        extractionType: 'relationship_extraction',
        confidence: 0.8,
        reasoning: 'Focus entity determination'
    }, graph);

    // Format relationship section
    const relationshipSection = formatRelationshipGraph(graph, focusEntity || undefined);

    // Combine base response with relationship analysis
    const enhancedResponse = `${baseResponse}\n\n---\n\n## Relationship Analysis\n\n${relationshipSection}`;

    logger.info('✅ Enhanced response with relationship analysis:', {
        originalLength: baseResponse.length,
        enhancedLength: enhancedResponse.length,
        relationshipsIncluded: graph.relationships.length
    });

    return enhancedResponse;
}
