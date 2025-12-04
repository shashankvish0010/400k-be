/**
 * Structured Extraction Service
 * 
 * Extracts structured entities (POs, invoices, contracts) from document chunks
 * with specific fields (PO numbers, dates, quantities, etc.)
 */

import { SearchResult } from './searchService';
import logger from '../utils/logger';

// Lazy import to avoid circular dependencies
let aiService: any = null;
async function getAIService() {
  if (!aiService) {
    aiService = (await import('./aiService')).default;
  }
  return aiService;
}

/**
 * Extract structured entities from chunks
 */
export interface StructuredEntity {
  identifier: string; // PO number, invoice number, etc.
  entityType: string; // purchase_order, invoice, contract, etc.
  fields: Record<string, any>; // deliveryDate, quantity, specification, etc.
  sourceChunkId: string;
  sourceDocId: string;
  confidence: number;
}

export interface StructuredExtractionResult {
  entities: StructuredEntity[];
  totalCount: number;
  confidence: number;
  metadata: {
    entityType: string;
    extractionMethod: string;
    fieldsExtracted: string[];
  };
}

/**
 * Extract entities from chunks based on entity type and fields
 */
export async function extractStructuredEntities(
  chunks: SearchResult[],
  entityType: string,
  extractionFields: string[],
  query?: string
): Promise<StructuredExtractionResult> {
  logger.info('🔄 Starting structured entity extraction:', {
    entityType,
    fields: extractionFields,
    chunks: chunks.length
  });

  try {
    const service = await getAIService();
    
    // Build extraction schema based on entity type and fields
    const schema = buildExtractionSchema(entityType, extractionFields);
    
    // Combine chunk texts
    const chunksText = chunks.map((c, i) => 
      `[Chunk ${i + 1} - Document: ${c.original_file_name || c.doc_id}]\n${c.text || ''}`
    ).join('\n\n---\n\n');

    const prompt = buildExtractionPrompt(entityType, extractionFields, schema, chunksText, query);

    const response = await service.chat([
      { role: 'user', content: prompt }
    ], {
      maxTokens: 4000,
      temperature: 0.1 // Low temperature for deterministic extraction
    });

    // Parse JSON response
    const jsonMatch = response.text.match(/\[[\s\S]*\]/);
    if (jsonMatch) {
      const extractedData = JSON.parse(jsonMatch[0]);
      if (Array.isArray(extractedData)) {
        // Map extracted data to StructuredEntity format
        const entities = mapToStructuredEntities(
          extractedData,
          chunks,
          entityType,
          extractionFields
        );

        logger.info('✅ Structured extraction complete:', {
          entityType,
          entitiesFound: entities.length,
          fieldsExtracted: extractionFields
        });

        return {
          entities,
          totalCount: entities.length,
          confidence: entities.length > 0 ? 0.9 : 0.3,
          metadata: {
            entityType,
            extractionMethod: 'llm',
            fieldsExtracted: extractionFields
          }
        };
      }
    }

    // Fallback: regex-based extraction
    logger.warn('⚠️ LLM extraction failed, falling back to regex');
    return extractWithRegex(chunks, entityType, extractionFields);
  } catch (error) {
    logger.error('❌ Structured extraction failed:', error);
    // Fallback to regex
    return extractWithRegex(chunks, entityType, extractionFields);
  }
}

/**
 * Build extraction schema based on entity type
 */
function buildExtractionSchema(entityType: string, fields: string[]): any {
  const baseSchema: Record<string, any> = {
    identifier: { type: 'string', description: 'Unique identifier (PO number, invoice number, etc.)' }
  };

  // Add field-specific schemas
  if (fields.includes('deliveryDate') || fields.includes('all_fields')) {
    baseSchema.deliveryDate = { type: 'string', format: 'date', description: 'Delivery date' };
  }
  if (fields.includes('quantity') || fields.includes('all_fields')) {
    baseSchema.quantity = { type: 'number', description: 'Quantity ordered' };
  }
  if (fields.includes('total') || fields.includes('all_fields')) {
    baseSchema.total = { type: 'number', description: 'Total amount' };
  }
  if (fields.includes('date') || fields.includes('all_fields')) {
    baseSchema.date = { type: 'string', format: 'date', description: 'Document date' };
  }
  if (fields.includes('specification') || fields.includes('all_fields')) {
    baseSchema.specification = { type: 'string', description: 'Part specification code' };
  }

  return baseSchema;
}

/**
 * Build extraction prompt
 */
function buildExtractionPrompt(
  entityType: string,
  fields: string[],
  schema: any,
  chunksText: string,
  query?: string
): string {
  const entityName = entityType === 'purchase_order' ? 'Purchase Order' :
                     entityType === 'invoice' ? 'Invoice' :
                     entityType === 'contract' ? 'Contract' : 'Document';

  const fieldsList = fields.length > 0 && !fields.includes('all_fields')
    ? fields.join(', ')
    : 'all available fields';

  return `Extract all ${entityName} entities from the following document chunks. ${query ? `Focus on entities relevant to: "${query}"` : ''}

For each ${entityName}, extract:
${Object.entries(schema).map(([field, desc]: [string, any]) => 
  `- ${field}: ${desc.description || field}`
).join('\n')}

Document chunks:
${chunksText}

Return a JSON array of objects, one per ${entityName} found. Each object must have:
- identifier: The ${entityName} number/ID (required)
- All other fields from the schema above

Example for Purchase Orders:
[
  {
    "identifier": "PO2205000065",
    "deliveryDate": "2024-03-15",
    "quantity": 100,
    "specification": "MS16995-10B"
  },
  {
    "identifier": "PO2205000066",
    "deliveryDate": "2024-04-20",
    "quantity": 50,
    "specification": "MS16995-20"
  }
]

Return ONLY a JSON array, no other text:`;
}

/**
 * Map extracted data to StructuredEntity format
 */
function mapToStructuredEntities(
  extractedData: any[],
  chunks: SearchResult[],
  entityType: string,
  fields: string[]
): StructuredEntity[] {
  const entities: StructuredEntity[] = [];
  const seenIdentifiers = new Set<string>();

  for (const item of extractedData) {
    if (!item || typeof item !== 'object' || !item.identifier) {
      continue; // Skip invalid items
    }

    const identifier = String(item.identifier).trim();
    if (!identifier || seenIdentifiers.has(identifier)) {
      continue; // Skip duplicates
    }
    seenIdentifiers.add(identifier);

    // Find source chunk (try to match by identifier in text)
    let sourceChunk = chunks[0]; // Default to first chunk
    let bestMatch = 0;
    for (const chunk of chunks) {
      const text = (chunk.text || '').toLowerCase();
      const identifierLower = identifier.toLowerCase();
      if (text.includes(identifierLower)) {
        const matchCount = (text.match(new RegExp(identifierLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length;
        if (matchCount > bestMatch) {
          bestMatch = matchCount;
          sourceChunk = chunk;
        }
      }
    }

    // Extract fields
    const entityFields: Record<string, any> = {};
    for (const field of fields.length > 0 && !fields.includes('all_fields') ? fields : Object.keys(item)) {
      if (field !== 'identifier' && item[field] !== undefined) {
        entityFields[field] = item[field];
      }
    }

    entities.push({
      identifier,
      entityType,
      fields: entityFields,
      sourceChunkId: sourceChunk.chunk_id || '',
      sourceDocId: sourceChunk.doc_id || '',
      confidence: 0.9
    });
  }

  return entities;
}

/**
 * Extract structured line items from all chunks (for deterministic mode)
 * Groups chunks by document and extracts structured data from each document
 */
export interface StructuredLineItem {
  poNumber?: string;
  invoiceNumber?: string;
  specCode?: string;
  partNumber?: string;
  quantity?: number;
  manufacturer?: string;
  deliveryDate?: string;
  amount?: number;
  sourceDocId: string;
  sourceChunkId: string;
  sourceFileName?: string;
}

export async function extractStructuredDataFromChunks(
  chunks: SearchResult[],
  querySpec: import('../types/queryTransformation').QuerySpec
): Promise<StructuredLineItem[]> {
  logger.info('🔄 Extracting structured data from all chunks:', {
    totalChunks: chunks.length,
    uniqueDocs: new Set(chunks.map(c => c.doc_id)).size
  });

  // Group chunks by document
  const docsMap = new Map<string, SearchResult[]>();
  for (const chunk of chunks) {
    const docId = chunk.doc_id || 'unknown';
    if (!docsMap.has(docId)) {
      docsMap.set(docId, []);
    }
    docsMap.get(docId)!.push(chunk);
  }

  const allLineItems: StructuredLineItem[] = [];

  // Determine entity type from query
  const docTypes = querySpec.filters?.doc_types || [];
  const entityType = docTypes.includes('invoice') 
    ? 'invoice' 
    : docTypes.includes('purchase_order')
    ? 'purchase_order'
    : 'document';

  // Determine extraction fields based on query requirements
  const extractionFields = determineExtractionFields(querySpec);

  logger.info('📋 Extraction configuration:', {
    entityType,
    extractionFields,
    documentCount: docsMap.size
  });

  // Process each document
  for (const [docId, docChunks] of docsMap) {
    try {
      // Extract structured entities from this document's chunks
      const extractionResult = await extractStructuredEntities(
        docChunks,
        entityType,
        extractionFields,
        querySpec.query_text
      );

      // Map to StructuredLineItem format
      for (const entity of extractionResult.entities) {
        const lineItem: StructuredLineItem = {
          sourceDocId: entity.sourceDocId,
          sourceChunkId: entity.sourceChunkId,
          sourceFileName: docChunks[0]?.original_file_name
        };

        // Extract PO number
        if (entityType === 'purchase_order') {
          lineItem.poNumber = entity.identifier;
        } else if (entity.fields.poNumber || entity.fields.po_number) {
          lineItem.poNumber = entity.fields.poNumber || entity.fields.po_number;
        }

        // Extract invoice number
        if (entityType === 'invoice') {
          lineItem.invoiceNumber = entity.identifier;
        } else if (entity.fields.invoiceNumber || entity.fields.invoice_number) {
          lineItem.invoiceNumber = entity.fields.invoiceNumber || entity.fields.invoice_number;
        }

        // Extract other fields
        if (entity.fields.specification || entity.fields.specCode || entity.fields.spec_code) {
          lineItem.specCode = entity.fields.specification || entity.fields.specCode || entity.fields.spec_code;
        }
        if (entity.fields.partNumber || entity.fields.part_number) {
          lineItem.partNumber = entity.fields.partNumber || entity.fields.part_number;
        }
        if (entity.fields.quantity !== undefined) {
          lineItem.quantity = typeof entity.fields.quantity === 'number' 
            ? entity.fields.quantity 
            : parseInt(entity.fields.quantity);
        }
        if (entity.fields.manufacturer) {
          lineItem.manufacturer = entity.fields.manufacturer;
        }
        if (entity.fields.deliveryDate || entity.fields.delivery_date) {
          lineItem.deliveryDate = entity.fields.deliveryDate || entity.fields.delivery_date;
        }
        if (entity.fields.total || entity.fields.amount) {
          lineItem.amount = typeof entity.fields.total === 'number'
            ? entity.fields.total
            : typeof entity.fields.amount === 'number'
            ? entity.fields.amount
            : parseFloat(entity.fields.total || entity.fields.amount || '0');
        }

        allLineItems.push(lineItem);
      }
    } catch (error) {
      logger.warn(`⚠️ Failed to extract from document ${docId}:`, error);
      // Continue with other documents
    }
  }

  logger.info('✅ Structured data extraction complete:', {
    lineItems: allLineItems.length,
    uniquePOs: new Set(allLineItems.map(i => i.poNumber).filter(Boolean)).size,
    uniqueInvoices: new Set(allLineItems.map(i => i.invoiceNumber).filter(Boolean)).size,
    uniqueDocs: new Set(allLineItems.map(i => i.sourceDocId)).size
  });

  return allLineItems;
}

/**
 * Determine which fields to extract based on query requirements
 */
function determineExtractionFields(querySpec: import('../types/queryTransformation').QuerySpec): string[] {
  const query = (querySpec.query_text || '').toLowerCase();
  const fields: string[] = [];

  // Check query for required fields
  if (query.includes('part number') || query.includes('part #')) {
    fields.push('partNumber');
  }
  if (query.includes('quantity') || query.includes('qty')) {
    fields.push('quantity');
  }
  if (query.includes('manufacturer')) {
    fields.push('manufacturer');
  }
  if (query.includes('delivery date') || query.includes('delivery')) {
    fields.push('deliveryDate');
  }
  if (query.includes('amount') || query.includes('total') || query.includes('cost') || query.includes('price')) {
    fields.push('total');
  }
  if (query.includes('specification') || query.includes('spec')) {
    fields.push('specification');
  }
  if (query.includes('po') || query.includes('purchase order')) {
    fields.push('poNumber');
  }
  if (query.includes('invoice')) {
    fields.push('invoiceNumber');
  }

  // If no specific fields mentioned, extract all
  if (fields.length === 0) {
    fields.push('all_fields');
  }

  return fields;
}

/**
 * Fallback: Extract entities using regex patterns
 */
function extractWithRegex(
  chunks: SearchResult[],
  entityType: string,
  fields: string[]
): StructuredExtractionResult {
  const entities: StructuredEntity[] = [];
  const seenIdentifiers = new Set<string>();

  // PO number patterns
  const poPattern = /(?:PO|Purchase Order|P\.O\.)[\s:]*([A-Z0-9\-]+)/gi;
  // Invoice number patterns
  const invoicePattern = /(?:Invoice|INV)[\s:]*([A-Z0-9\-]+)/gi;
  // Date patterns
  const datePattern = /(\d{4}-\d{2}-\d{2}|\d{2}\/\d{2}\/\d{4})/g;
  // Quantity patterns
  const quantityPattern = /(?:Quantity|Qty|QTY)[\s:]*(\d+)/gi;
  // Specification patterns (MS codes, etc.)
  const specPattern = /(MS\d+[-\d]*[A-Z]?|[A-Z]{2,}\d+[-\d]*[A-Z]?)/gi;

  for (const chunk of chunks) {
    const text = chunk.text || '';
    
    // Extract identifiers based on entity type
    let identifierPattern = poPattern;
    if (entityType === 'invoice') {
      identifierPattern = invoicePattern;
    }

    const identifierMatches = text.matchAll(identifierPattern);
    for (const match of identifierMatches) {
      const identifier = match[1].trim();
      if (!identifier || seenIdentifiers.has(identifier)) {
        continue;
      }
      seenIdentifiers.add(identifier);

      // Extract fields from surrounding text
      const entityFields: Record<string, any> = {};
      
      if (fields.includes('deliveryDate') || fields.includes('all_fields')) {
        const dates = text.match(datePattern);
        if (dates && dates.length > 0) {
          entityFields.deliveryDate = dates[0];
        }
      }
      
      if (fields.includes('quantity') || fields.includes('all_fields')) {
        const qtyMatch = text.match(quantityPattern);
        if (qtyMatch) {
          entityFields.quantity = parseInt(qtyMatch[1]);
        }
      }
      
      if (fields.includes('specification') || fields.includes('all_fields')) {
        const specs = text.match(specPattern);
        if (specs && specs.length > 0) {
          entityFields.specification = specs[0];
        }
      }

      entities.push({
        identifier,
        entityType,
        fields: entityFields,
        sourceChunkId: chunk.chunk_id || '',
        sourceDocId: chunk.doc_id || '',
        confidence: 0.6 // Lower confidence for regex extraction
      });
    }
  }

  return {
    entities,
    totalCount: entities.length,
    confidence: entities.length > 0 ? 0.6 : 0.3,
    metadata: {
      entityType,
      extractionMethod: 'regex',
      fieldsExtracted: fields
    }
  };
}

