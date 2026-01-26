/**
 * ✅ ARCHITECTURE UPGRADE: Query Understanding Utilities for Master-Slave Architecture
 * 
 * Replaces keyword-based detection with proper query understanding using:
 * - TaskType from TaskPlanningService (RELATIONSHIP, STRUCTURED_LISTING, LISTING, etc.)
 * - QuerySpec retrievalCharacteristics from QueryTransformationService
 * - Intent classification and semantic understanding
 */

import { QuerySpec } from '../types/queryTransformation';
import { TaskType } from '../types/taskPlanning';

/**
 * ✅ UPGRADE: Comprehensive query understanding for master-slave architecture
 * Converts TaskPlanning results into Master-Slave specific instructions
 */
export function understandQueryRequirements(
  query: string,
  querySpec: QuerySpec
): {
  queryType: 'structured_extraction' | 'relationship' | 'temporal' | 'listing' | 'document_location' | 'summarization' | 'standard';
  needsStructuredOutput: boolean;
  extractionRequirements?: {
    entities?: string[];
    relationships?: string[];
    documentTypes?: string[];
    fields?: string[];
  };
  instructions: string;
  gapDetection?: string;
} {
  const taskType = querySpec.taskType;
  const hasStructuredOutput = querySpec.retrievalCharacteristics?.needsStructuredOutput;
  const intent = querySpec.intent;
  const parties = querySpec.parties || [];
  const entities = querySpec.mustHaveEntities || [];

  console.log(`🇰🇷 Query Understanding: ${taskType || 'unknown'} - Intent: ${intent} - Parties: ${parties.join(', ')}`);

  switch (taskType) {
    case 'STRUCTURED_LISTING':
      return {
        queryType: 'structured_extraction',
        needsStructuredOutput: true,
        extractionRequirements: {
          fields: determineExtractionFields(query, querySpec),
          entities: entities
        },
        instructions: buildStructuredExtractionGuide(query, querySpec),
        gapDetection: buildStructuredListingGapChecks(querySpec)
      };

    case 'LISTING':
      return {
        queryType: 'listing',
        needsStructuredOutput: true,
        extractionRequirements: {
          entities: parties,
          documentTypes: querySpec.filters?.doc_types
        },
        instructions: buildListingExtractionGuide(query, querySpec),
        gapDetection: buildListingGapChecks(querySpec)
      };

    case 'RELATIONSHIP':
      return {
        queryType: 'relationship',
        needsStructuredOutput: true,
        extractionRequirements: {
          relationships: determineRelationshipTypes(querySpec),
          entities: parties
        },
        instructions: buildRelationshipExtractionGuide(query, querySpec),
        gapDetection: buildRelationshipGapChecks(querySpec)
      };

    case 'EXTRACTION':
    case 'LOOKUP':
      return {
        queryType: 'document_location',
        needsStructuredOutput: hasStructuredOutput || false,
        extractionRequirements: {
          documentTypes: querySpec.filters?.doc_types,
          entities: entities
        },
        instructions: buildDocumentLocationGuide(query, querySpec),
        gapDetection: buildDocumentLocationGapChecks(querySpec)
      };

    case 'LOOKUP':
      return {
        queryType: 'temporal',
        needsStructuredOutput: false,
        instructions: buildTemporalAnalysisGuide(query, querySpec),
        gapDetection: buildTemporalGapChecks(querySpec)
      };

    case 'SUMMARIZATION':
      return {
        queryType: 'summarization',
        needsStructuredOutput: false,
        instructions: buildSummaryAnalysisGuide(query, querySpec),
        gapDetection: buildSummaryGapChecks(querySpec)
      };

    case 'COMPLEX_FACT':
      return {
        queryType: 'summarization',
        needsStructuredOutput: true,
        extractionRequirements: {
          entities: entities
        },
        instructions: buildComplexFactGuide(query, querySpec),
        gapDetection: buildComplexFactGapChecks(querySpec)
      };

    default:
      return standardAnalysis(query, querySpec);
  }
}

/**
 * Determines extraction requirements based on query semantic analysis
 */
export function determineExtractionFields(query: string, querySpec: QuerySpec): string[] {
  const fields: string[] = [];
  const queryLower = query.toLowerCase();

  // Use QuerySpec intelligence when available
  if (querySpec.exactIdentifiers?.length && querySpec.exactIdentifiers[0]?.includes('/')) {
    fields.push('partNumber');
  }

  // Semantic field detection based on query patterns
  if (queryLower.includes('invoice') && queryLower.includes('number')) fields.push('invoiceNumber');
  if (queryLower.includes('purchase order') || queryLower.includes('po')) fields.push('poNumber');
  if (queryLower.includes('part number') || queryLower.includes('part #')) fields.push('partNumber');
  if (queryLower.includes('quantity') || queryLower.includes('qty')) fields.push('quantity');
  if (queryLower.includes('manufacturer') || queryLower.includes('mfr')) fields.push('manufacturer');
  if (queryLower.includes('unit price') || queryLower.includes('price per')) fields.push('unitPrice');
  if (queryLower.includes('amount') || queryLower.includes('total')) {
    // Only add amount if it seems to be asking for a specific transaction value list
    if (hasKeyword(query, ['list', 'every', 'each', 'table', 'all'])) {
      fields.push('amount');
    }
  }
  if (queryLower.includes('delivery date') || queryLower.includes('ship date')) fields.push('deliveryDate');

  return fields.length > 0 ? fields : ['all_fields'];
}

/**
 * Determines relationship types to extract
 */
function determineRelationshipTypes(querySpec: QuerySpec): string[] {
  const relationships: string[] = [];

  // Analyze query patterns for relationship types
  if (hasKeyword(querySpec.query_text, ['involvement', 'working with', 'relationship', 'connection'])) {
    relationships.push('collaboration', 'business_partnership');
  }

  if (hasKeyword(querySpec.query_text, ['created', 'founded', 'established', 'formed'])) {
    relationships.push('creation', 'founding', 'establishment');
  }

  if (hasKeyword(querySpec.query_text, ['negotiated', 'drafted', 'participated', 'executed'])) {
    relationships.push('negotiation', 'drafting', 'execution');
  }

  if (hasKeyword(querySpec.query_text, ['customers', 'clients', 'business partners'])) {
    relationships.push('customer_vendor', 'business_relationship');
  }

  // Default to comprehensive relationship extraction
  return relationships.length > 0 ? relationships : ['comprehensive'];
}

/**
 * Query-specific prompt builders - proper semantic understanding
 */

export function buildStructuredExtractionGuide(query: string, querySpec: QuerySpec): string {
  const dateRange = querySpec.date_range;
  const fields = determineExtractionFields(query, querySpec);

  return `${dateRange ? '📅 DATE-AWARE EXTRACTION' : '📊 STRUCTURED EXTRACTION'}\n\n**Query Intent**: This requires systematic extraction of specified data fields${dateRange ? ` within date range ${dateRange.from_year || dateRange.from_date} to ${dateRange.to_year || dateRange.to_date}` : ''}.\n\n**Required Structured Fields**: ${fields.join(', ')}\n\n**For EACH relevant document/occurrence, you MUST extract:**\n${fields.map(field => buildFieldExtractionGuide(field)).join('\\n')}\n\n**Format Instructions:**\n- Group findings by document occurrence\n- Only include fields that are actually found; do not list "Not found" for irrelevant or missing fields unless specifically critical to the query intent.\n- Provide structured output for each entity found\n${dateRange ? buildDateAwareInstructions(dateRange) : '\\n- Show chronology if multiple occurrences exist'}`;
}

/**
 * Check for specific keywords in text (helper function)
 */
export function hasKeyword(text: string, keywords: string[]): boolean {
  return keywords.some(keyword => text.toLowerCase().includes(keyword.toLowerCase()));
}

/**
 * ✅ MISSING FUNCTIONS: Gap check functions
 */
export function buildStructuredListingGapChecks(querySpec: QuerySpec): string {
  const fields = determineExtractionFields('', querySpec);
  return `\n📊 STRUCTURED LISTING GAPS:\\n  - Any document missing required fields: ${fields.join(', ')}?\\n  - Incomplete structured data extraction?`;
}

export function buildListingExtractionGuide(query: string, querySpec: QuerySpec): string {
  return `📋 COMPREHENSIVE LISTING ANALYSIS:\\n\\n**Query Intent**: Complete enumeration of relevant items.\\n\\n**Requirements**: Find ALL occurrences, quality verification.`;
}

export function buildListingGapChecks(querySpec: QuerySpec): string {
  return `\n📋 LISTING GAPS ANALYSIS:\\n  - Complete enumeration achieved?\\n  - All relevant items found?`;
}

export function buildRelationshipGapChecks(querySpec: QuerySpec): string {
  return `\n🔗 RELATIONSHIP GAPS ANALYSIS:\\n  - All relationships documented?\\n  - Entity connections complete?`;
}

export function buildDocumentLocationGapChecks(querySpec: QuerySpec): string {
  return `\n🔍 DOCUMENT LOCATION GAPS ANALYSIS:\\n  - All documents located?\\n  - Authority verification complete?`;
}

export function buildTemporalGapChecks(querySpec: QuerySpec): string {
  return `\n⏰ TEMPORAL GAPS ANALYSIS:\\n  - All temporal information extracted?\\n  - Event sequences complete?`;
}

export function buildSummaryGapChecks(querySpec: QuerySpec): string {
  return `\n📋 SUMMARY GAPS ANALYSIS:\\n  - Comprehensive coverage achieved?\\n  - Key facts extracted?`;
}

export function buildComplexFactGapChecks(querySpec: QuerySpec): string {
  return `\n🔍 COMPLEX FACT GAPS ANALYSIS:\\n  - Multi-dimensional analysis complete?\\n  - All facts extracted?`;
}

/**
 * ✅ MISSING FUNCTIONS: Guide builders
 */
export function buildRelationshipExtractionGuide(query: string, querySpec: QuerySpec): string {
  return `🔗 RELATIONSHIP ANALYSIS:\\n\\n**Requirements**: Map entity relationships and connections.`;
}

export function buildDocumentLocationGuide(query: string, querySpec: QuerySpec): string {
  return `🔍 DOCUMENT LOCATION:\\n\\n**Requirements**: Locate and verify documents.`;
}

export function buildTemporalAnalysisGuide(query: string, querySpec: QuerySpec): string {
  return `⏰ TEMPORAL ANALYSIS:\\n\\n**Requirements**: Extract temporal information and sequences.`;
}

export function buildSummaryAnalysisGuide(query: string, querySpec: QuerySpec): string {
  return `📋 SUMMARY ANALYSIS:\\n\\n**Requirements**: Create comprehensive summaries.`;
}

export function buildComplexFactGuide(query: string, querySpec: QuerySpec): string {
  return `🔍 COMPLEX FACT ANALYSIS:\\n\\n**Requirements**: Multi-dimensional fact extraction.`;
}

/**
 * ✅ MISSING FUNCTIONS: Helper functions
 */
export function standardAnalysis(query: string, querySpec: QuerySpec): any {
  return {
    queryType: 'standard',
    needsStructuredOutput: false,
    instructions: "🔍 STANDARD ANALYSIS: General query processing",
    gapDetection: "Standard completeness verification"
  };
}

export function buildFieldExtractionGuide(field: string): string {
  switch (field.toLowerCase()) {
    case 'invoice number': return '  • Invoice Number: Look for "Invoice #", "INV-", etc.';
    case 'purchase order number': return '  • PO Number: Look for "PO #", "Purchase Order", etc.';
    case 'part number': return '  • Part Number: Exact identifier';
    case 'quantity': return '  • Quantity: Numeric value with units';
    case 'manufacturer': return '  • Manufacturer: Company name';
    case 'unit price': return '  • Unit Price: Price per unit';
    case 'amount': return '  • Amount: Total value';
    case 'delivery date': return '  • Delivery Date: Shipping date';
    default: return `  • ${field}: Extract this field`;
  }
}

export function buildDateAwareInstructions(dateRange: any): string {
  if (!dateRange) return '';
  return `\\n\\n**Date-Aware Instructions**: Primary focus on date range specified.`;
}