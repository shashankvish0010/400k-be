/**
 * Filtering Service
 * 
 * Filters extracted entities by criteria (exact codes, semantic terms, etc.)
 */

import { StructuredEntity } from './structuredExtractionService';
import logger from '../utils/logger';

export interface FilterCriteria {
  exactCodes?: string[]; // Exact codes to match (MS16995-10B, etc.)
  semanticTerms?: string[]; // Semantic terms (screws, bolts, etc.)
  dateRange?: {
    from?: Date;
    to?: Date;
  };
  minQuantity?: number;
  maxQuantity?: number;
}

export interface FilterResult {
  filteredEntities: StructuredEntity[];
  filteredOut: number;
  totalBefore: number;
  totalAfter: number;
  filterCriteria: FilterCriteria;
}

/**
 * Filter entities by criteria
 */
export function filterEntities(
  entities: StructuredEntity[],
  criteria: FilterCriteria
): FilterResult {
  logger.info('🔄 Filtering entities:', {
    totalEntities: entities.length,
    criteria: {
      exactCodes: criteria.exactCodes?.length || 0,
      semanticTerms: criteria.semanticTerms?.length || 0
    }
  });

  const filtered: StructuredEntity[] = [];
  let filteredOut = 0;

  for (const entity of entities) {
    let matches = true;

    // Filter by exact codes (in specification field or identifier)
    if (criteria.exactCodes && criteria.exactCodes.length > 0) {
      const entityText = JSON.stringify(entity).toUpperCase();
      const hasCode = criteria.exactCodes.some(code => 
        entityText.includes(code.toUpperCase()) ||
        entity.fields.specification?.toUpperCase().includes(code.toUpperCase())
      );
      
      if (!hasCode) {
        matches = false;
      }
    }

    // Filter by semantic terms (in any field)
    if (matches && criteria.semanticTerms && criteria.semanticTerms.length > 0) {
      const entityText = JSON.stringify(entity).toLowerCase();
      const hasTerm = criteria.semanticTerms.some(term =>
        entityText.includes(term.toLowerCase())
      );
      
      if (!hasTerm) {
        matches = false;
      }
    }

    // Filter by date range
    if (matches && criteria.dateRange) {
      const dateField = entity.fields.deliveryDate || entity.fields.date;
      if (dateField) {
        try {
          const entityDate = new Date(dateField);
          if (criteria.dateRange.from && entityDate < criteria.dateRange.from) {
            matches = false;
          }
          if (criteria.dateRange.to && entityDate > criteria.dateRange.to) {
            matches = false;
          }
        } catch {
          // Invalid date, skip date filtering for this entity
        }
      }
    }

    // Filter by quantity range
    if (matches && (criteria.minQuantity !== undefined || criteria.maxQuantity !== undefined)) {
      const quantity = entity.fields.quantity;
      if (quantity !== undefined) {
        if (criteria.minQuantity !== undefined && quantity < criteria.minQuantity) {
          matches = false;
        }
        if (criteria.maxQuantity !== undefined && quantity > criteria.maxQuantity) {
          matches = false;
        }
      }
    }

    if (matches) {
      filtered.push(entity);
    } else {
      filteredOut++;
    }
  }

  logger.info('✅ Filtering complete:', {
    totalBefore: entities.length,
    totalAfter: filtered.length,
    filteredOut
  });

  return {
    filteredEntities: filtered,
    filteredOut,
    totalBefore: entities.length,
    totalAfter: filtered.length,
    filterCriteria: criteria
  };
}

