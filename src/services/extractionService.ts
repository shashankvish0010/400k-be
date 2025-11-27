/**
 * Structured Extraction Service
 * 
 * Extracts structured data from document chunks using LLM
 */

import { ExtractionRequest, ExtractionResult, ExtractionType } from '../types/extractionTypes';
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
 * Extract structured data from chunks
 */
export async function extractStructuredData(
  request: ExtractionRequest
): Promise<ExtractionResult> {
  logger.info('🔄 Starting structured extraction:', {
    type: request.extractionType,
    chunks: request.chunks.length,
    query: request.query.substring(0, 100)
  });

  try {
    switch (request.extractionType) {
      case 'amounts':
        return await extractAmounts(request.chunks, request.query);
      case 'dates':
        return await extractDates(request.chunks, request.query);
      case 'entities':
        return await extractEntities(request.chunks, request.entityType || 'all', request.query);
      case 'products':
        return await extractProducts(request.chunks, request.query);
      case 'custom':
        return await extractCustom(request.chunks, request.query, request.schema);
      default:
        throw new Error(`Unknown extraction type: ${request.extractionType}`);
    }
  } catch (error) {
    logger.error('❌ Extraction failed:', error);
    throw error;
  }
}

/**
 * Extract currency amounts from chunks
 */
export async function extractAmounts(
  chunks: SearchResult[],
  query: string
): Promise<ExtractionResult> {
  const service = await getAIService();
  
  const chunksText = chunks.map((c, i) => 
    `[Chunk ${i + 1}]\n${c.text || ''}`
  ).join('\n\n');

  const prompt = `Extract all currency amounts and numeric values from the following document chunks. Focus on amounts relevant to: "${query}"

Document chunks:
${chunksText}

Return a JSON array of numbers representing all amounts found. Include currency symbols if present, but convert to numbers.
Example: ["$1000", "$500", "2000"] should return [1000, 500, 2000]

Return only a JSON array: [number1, number2, ...]`;

  try {
    const response = await service.chat([
      { role: 'user', content: prompt }
    ], {
      maxTokens: 1000,
      temperature: 0.1
    });

    const jsonMatch = response.text.match(/\[[\s\S]*\]/);
    if (jsonMatch) {
      const amounts = JSON.parse(jsonMatch[0]);
      if (Array.isArray(amounts)) {
        // Validate and convert to numbers
        const validAmounts = amounts
          .map(a => {
            if (typeof a === 'number') return a;
            if (typeof a === 'string') {
              // Remove currency symbols and commas
              const cleaned = a.replace(/[$,€£¥₹,\s]/g, '');
              const num = parseFloat(cleaned);
              return isNaN(num) ? null : num;
            }
            return null;
          })
          .filter((a): a is number => a !== null);

        return {
          extractedData: validAmounts,
          confidence: validAmounts.length > 0 ? 0.9 : 0.3,
          sourceChunks: chunks.map(c => c.chunk_id || ''),
          metadata: {
            extractionMethod: 'llm',
            rawExtractions: amounts
          }
        };
      }
    }
  } catch (error) {
    logger.warn('Failed to extract amounts with LLM:', error);
  }

  // Fallback: regex extraction
  const regexAmounts = extractAmountsRegex(chunks);
  return {
    extractedData: regexAmounts,
    confidence: 0.6,
    sourceChunks: chunks.map(c => c.chunk_id || ''),
    metadata: {
      extractionMethod: 'regex'
    }
  };
}

/**
 * Extract dates from chunks
 */
export async function extractDates(
  chunks: SearchResult[],
  query: string
): Promise<ExtractionResult> {
  const service = await getAIService();
  
  const chunksText = chunks.map((c, i) => 
    `[Chunk ${i + 1}]\n${c.text || ''}`
  ).join('\n\n');

  const prompt = `Extract all dates from the following document chunks. Focus on dates relevant to: "${query}"

Document chunks:
${chunksText}

Return a JSON array of date strings in ISO format (YYYY-MM-DD).
Example: ["2024-01-15", "2024-03-22", "2024-12-31"]

Return only a JSON array: ["date1", "date2", ...]`;

  try {
    const response = await service.chat([
      { role: 'user', content: prompt }
    ], {
      maxTokens: 1000,
      temperature: 0.1
    });

    const jsonMatch = response.text.match(/\[[\s\S]*\]/);
    if (jsonMatch) {
      const dateStrings = JSON.parse(jsonMatch[0]);
      if (Array.isArray(dateStrings)) {
        const dates = dateStrings
          .map(d => {
            try {
              const date = new Date(d);
              return isNaN(date.getTime()) ? null : date;
            } catch {
              return null;
            }
          })
          .filter((d): d is Date => d !== null);

        return {
          extractedData: dates,
          confidence: dates.length > 0 ? 0.9 : 0.3,
          sourceChunks: chunks.map(c => c.chunk_id || ''),
          metadata: {
            extractionMethod: 'llm',
            rawExtractions: dateStrings
          }
        };
      }
    }
  } catch (error) {
    logger.warn('Failed to extract dates with LLM:', error);
  }

  // Fallback: regex extraction
  const regexDates = extractDatesRegex(chunks);
  return {
    extractedData: regexDates,
    confidence: 0.6,
    sourceChunks: chunks.map(c => c.chunk_id || ''),
    metadata: {
      extractionMethod: 'regex'
    }
  };
}

/**
 * Extract entities from chunks
 */
export async function extractEntities(
  chunks: SearchResult[],
  entityType: string,
  query: string
): Promise<ExtractionResult> {
  const service = await getAIService();
  
  const chunksText = chunks.map((c, i) => 
    `[Chunk ${i + 1}]\n${c.text || ''}`
  ).join('\n\n');

  const prompt = `Extract ${entityType} entities from the following document chunks. Focus on entities relevant to: "${query}"

Document chunks:
${chunksText}

Return a JSON array of unique entity names.
Example: ["Entity 1", "Entity 2", "Entity 3"]

Return only a JSON array: ["entity1", "entity2", ...]`;

  try {
    const response = await service.chat([
      { role: 'user', content: prompt }
    ], {
      maxTokens: 1000,
      temperature: 0.2
    });

    const jsonMatch = response.text.match(/\[[\s\S]*\]/);
    if (jsonMatch) {
      const entities = JSON.parse(jsonMatch[0]);
      if (Array.isArray(entities)) {
        // Deduplicate
        const uniqueEntities = Array.from(new Set(entities.map((e: any) => String(e).trim())));

        return {
          extractedData: uniqueEntities,
          confidence: uniqueEntities.length > 0 ? 0.85 : 0.3,
          sourceChunks: chunks.map(c => c.chunk_id || ''),
          metadata: {
            extractionMethod: 'llm',
            entityType
          }
        };
      }
    }
  } catch (error) {
    logger.warn('Failed to extract entities with LLM:', error);
  }

  return {
    extractedData: [],
    confidence: 0.3,
    sourceChunks: chunks.map(c => c.chunk_id || ''),
    metadata: {
      extractionMethod: 'llm-fallback'
    }
  };
}

/**
 * Extract products from chunks
 */
export async function extractProducts(
  chunks: SearchResult[],
  query: string
): Promise<ExtractionResult> {
  const service = await getAIService();
  
  const chunksText = chunks.map((c, i) => 
    `[Chunk ${i + 1}]\n${c.text || ''}`
  ).join('\n\n');

  const prompt = `Extract all products mentioned in the following document chunks. Focus on products relevant to: "${query}"

Document chunks:
${chunksText}

Return a JSON array of objects with "name" and optional "description" fields.
Example: [{"name": "Product A", "description": "Description of A"}, {"name": "Product B"}]

Return only a JSON array: [{"name": "...", "description": "..."}, ...]`;

  try {
    const response = await service.chat([
      { role: 'user', content: prompt }
    ], {
      maxTokens: 2000,
      temperature: 0.2
    });

    const jsonMatch = response.text.match(/\[[\s\S]*\]/);
    if (jsonMatch) {
      const products = JSON.parse(jsonMatch[0]);
      if (Array.isArray(products)) {
        // Validate structure
        const validProducts = products
          .filter(p => p && typeof p === 'object' && p.name)
          .map(p => ({
            name: String(p.name).trim(),
            description: p.description ? String(p.description).trim() : undefined
          }));

        // Deduplicate by name
        const uniqueProducts = Array.from(
          new Map(validProducts.map(p => [p.name.toLowerCase(), p])).values()
        );

        return {
          extractedData: uniqueProducts,
          confidence: uniqueProducts.length > 0 ? 0.9 : 0.3,
          sourceChunks: chunks.map(c => c.chunk_id || ''),
          metadata: {
            extractionMethod: 'llm'
          }
        };
      }
    }
  } catch (error) {
    logger.warn('Failed to extract products with LLM:', error);
  }

  return {
    extractedData: [],
    confidence: 0.3,
    sourceChunks: chunks.map(c => c.chunk_id || ''),
    metadata: {
      extractionMethod: 'llm-fallback'
    }
  };
}

/**
 * Extract custom data with schema
 */
async function extractCustom(
  chunks: SearchResult[],
  query: string,
  schema?: any
): Promise<ExtractionResult> {
  const service = await getAIService();
  
  const chunksText = chunks.map((c, i) => 
    `[Chunk ${i + 1}]\n${c.text || ''}`
  ).join('\n\n');

  const schemaStr = schema ? JSON.stringify(schema, null, 2) : 'any structure';

  const prompt = `Extract structured data from the following document chunks according to the schema. Focus on data relevant to: "${query}"

Schema:
${schemaStr}

Document chunks:
${chunksText}

Return a JSON array of objects matching the schema.

Return only a JSON array: [{...}, {...}, ...]`;

  try {
    const response = await service.chat([
      { role: 'user', content: prompt }
    ], {
      maxTokens: 2000,
      temperature: 0.2
    });

    const jsonMatch = response.text.match(/\[[\s\S]*\]/);
    if (jsonMatch) {
      const data = JSON.parse(jsonMatch[0]);
      if (Array.isArray(data)) {
        // Validate against schema if provided
        const validationErrors: string[] = [];
        if (schema) {
          // Basic validation (can be enhanced)
          for (const item of data) {
            if (!validateExtraction(item, schema)) {
              validationErrors.push(`Item validation failed: ${JSON.stringify(item)}`);
            }
          }
        }

        return {
          extractedData: data,
          confidence: validationErrors.length === 0 ? 0.85 : 0.6,
          sourceChunks: chunks.map(c => c.chunk_id || ''),
          metadata: {
            extractionMethod: 'llm',
            validationErrors
          }
        };
      }
    }
  } catch (error) {
    logger.warn('Failed to extract custom data with LLM:', error);
  }

  return {
    extractedData: [],
    confidence: 0.3,
    sourceChunks: chunks.map(c => c.chunk_id || ''),
    metadata: {
      extractionMethod: 'llm-fallback'
    }
  };
}

/**
 * Validate extraction against schema
 */
export function validateExtraction(data: any, schema: any): boolean {
  // Basic validation - can be enhanced with JSON Schema validation
  if (!schema || typeof schema !== 'object') {
    return true; // No schema to validate against
  }

  if (typeof data !== 'object' || data === null) {
    return false;
  }

  // Check required fields if specified
  if (schema.required && Array.isArray(schema.required)) {
    for (const field of schema.required) {
      if (!(field in data)) {
        return false;
      }
    }
  }

  // Check field types if specified
  if (schema.properties && typeof schema.properties === 'object') {
    for (const [field, fieldSchema] of Object.entries(schema.properties)) {
      if (field in data) {
        const value = data[field];
        const type = (fieldSchema as any).type;
        if (type && typeof value !== type) {
          return false;
        }
      }
    }
  }

  return true;
}

/**
 * Extract amounts using regex (fallback)
 */
function extractAmountsRegex(chunks: SearchResult[]): number[] {
  const amounts: number[] = [];
  const amountPattern = /\$?\s*(\d{1,3}(?:,\d{3})*(?:\.\d{2})?)/g;

  for (const chunk of chunks) {
    const text = chunk.text || '';
    const matches = text.matchAll(amountPattern);
    for (const match of matches) {
      const amountStr = match[1].replace(/,/g, '');
      const amount = parseFloat(amountStr);
      if (!isNaN(amount)) {
        amounts.push(amount);
      }
    }
  }

  return amounts;
}

/**
 * Extract dates using regex (fallback)
 */
function extractDatesRegex(chunks: SearchResult[]): Date[] {
  const dates: Date[] = [];
  const datePatterns = [
    /\d{4}-\d{2}-\d{2}/g, // YYYY-MM-DD
    /\d{2}\/\d{2}\/\d{4}/g, // MM/DD/YYYY
    /\d{2}-\d{2}-\d{4}/g, // MM-DD-YYYY
  ];

  for (const chunk of chunks) {
    const text = chunk.text || '';
    for (const pattern of datePatterns) {
      const matches = text.matchAll(pattern);
      for (const match of matches) {
        try {
          const date = new Date(match[0]);
          if (!isNaN(date.getTime())) {
            dates.push(date);
          }
        } catch {
          // Skip invalid dates
        }
      }
    }
  }

  return dates;
}

