/**
 * Aggregation Service
 * 
 * Aggregates extracted data using various operations
 */

import { AggregationRequest, AggregationResult, AggregationOperation, ExtractionResult } from '../types/extractionTypes';
import logger from '../utils/logger';

/**
 * Aggregate data from extraction results
 */
export async function aggregateData(
  extractionResults: ExtractionResult[],
  operation: AggregationOperation
): Promise<AggregationResult> {
  logger.info('🔄 Starting aggregation:', {
    operation,
    inputCount: extractionResults.length
  });

  try {
    // Extract all data from extraction results
    const allData: any[] = [];
    for (const result of extractionResults) {
      if (Array.isArray(result.extractedData)) {
        allData.push(...result.extractedData);
      } else {
        allData.push(result.extractedData);
      }
    }

    let result: any;
    let outputCount: number;

    switch (operation) {
      case 'sum':
        result = sumAmounts(allData);
        outputCount = 1;
        break;
      case 'avg':
        result = averageAmounts(allData);
        outputCount = 1;
        break;
      case 'count':
        result = allData.length;
        outputCount = 1;
        break;
      case 'list':
        result = deduplicateList(allData);
        outputCount = result.length;
        break;
      case 'min':
        result = Math.min(...allData.filter(d => typeof d === 'number'));
        outputCount = 1;
        break;
      case 'max':
        result = Math.max(...allData.filter(d => typeof d === 'number'));
        outputCount = 1;
        break;
      default:
        throw new Error(`Unknown aggregation operation: ${operation}`);
    }

    logger.info('✅ Aggregation complete:', {
      operation,
      result,
      outputCount
    });

    return {
      result,
      operation,
      inputCount: allData.length,
      outputCount
    };
  } catch (error) {
    logger.error('❌ Aggregation failed:', error);
    throw error;
  }
}

/**
 * Sum numeric amounts
 */
export function sumAmounts(amounts: number[]): number {
  const validAmounts = amounts.filter(a => typeof a === 'number' && !isNaN(a));
  return validAmounts.reduce((sum, amount) => sum + amount, 0);
}

/**
 * Calculate average of numeric amounts
 */
export function averageAmounts(amounts: number[]): number {
  const validAmounts = amounts.filter(a => typeof a === 'number' && !isNaN(a));
  if (validAmounts.length === 0) {
    return 0;
  }
  const sum = sumAmounts(validAmounts);
  return sum / validAmounts.length;
}

/**
 * Deduplicate list items
 */
export function deduplicateList(items: any[]): any[] {
  // For primitive values
  if (items.length === 0) {
    return [];
  }

  // Check if items are objects
  if (typeof items[0] === 'object' && items[0] !== null) {
    // Deduplicate objects by JSON stringification
    const seen = new Set<string>();
    const unique: any[] = [];
    
    for (const item of items) {
      const key = JSON.stringify(item);
      if (!seen.has(key)) {
        seen.add(key);
        unique.push(item);
      }
    }
    
    return unique;
  }

  // For primitive values, use Set
  return Array.from(new Set(items));
}

/**
 * Group items by a field
 */
export function groupByField(
  items: any[],
  field: string
): Record<string, any[]> {
  const groups: Record<string, any[]> = {};

  for (const item of items) {
    if (typeof item === 'object' && item !== null && field in item) {
      const key = String(item[field]);
      if (!groups[key]) {
        groups[key] = [];
      }
      groups[key].push(item);
    }
  }

  return groups;
}

