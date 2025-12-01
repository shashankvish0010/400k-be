/**
 * QuerySpec State Manager
 * 
 * Manages active QuerySpec and task state for stateful refinements
 */

import { QuerySpec } from '../types/queryTransformation';
import { TaskPlan } from '../types/taskPlanning';
import logger from '../utils/logger';

interface ActiveQueryState {
  queryId: string;
  querySpec: QuerySpec;
  taskPlan: TaskPlan;
  timestamp: Date;
}

class QuerySpecStateManager {
  private activeStates: Map<string, ActiveQueryState> = new Map(); // sessionId -> state
  
  /**
   * Set active state for a session
   */
  setActiveState(sessionId: string, querySpec: QuerySpec, taskPlan: TaskPlan): void {
    const state: ActiveQueryState = {
      queryId: `${sessionId}-${Date.now()}`,
      querySpec: { ...querySpec },
      taskPlan: { ...taskPlan },
      timestamp: new Date()
    };
    
    this.activeStates.set(sessionId, state);
    logger.info('💾 Stored active query state', {
      sessionId,
      taskType: taskPlan.taskType,
      retrievalStrategy: taskPlan.retrievalStrategy
    });
  }
  
  /**
   * Get active state for a session
   */
  getActiveState(sessionId: string): ActiveQueryState | null {
    const state = this.activeStates.get(sessionId);
    if (!state) {
      return null;
    }
    
    // Check if state is stale (older than 30 minutes)
    const age = Date.now() - state.timestamp.getTime();
    const maxAge = 30 * 60 * 1000; // 30 minutes
    if (age > maxAge) {
      logger.info('⏰ Active state is stale, clearing', { sessionId, age });
      this.activeStates.delete(sessionId);
      return null;
    }
    
    return state;
  }
  
  /**
   * Clear active state for a session
   */
  clearActiveState(sessionId: string): void {
    this.activeStates.delete(sessionId);
    logger.info('🗑️ Cleared active query state', { sessionId });
  }
  
  /**
   * Apply filter refinement to active QuerySpec
   */
  applyFilterRefinement(sessionId: string, filterInstructions: string): QuerySpec | null {
    const state = this.getActiveState(sessionId);
    if (!state) {
      logger.warn('⚠️ No active state found for filter refinement', { sessionId });
      return null;
    }
    
    const updatedQuerySpec: QuerySpec = { ...state.querySpec };
    
    // Parse filter instructions
    const lowerInstructions = filterInstructions.toLowerCase();
    
    // Initialize filters if not present
    if (!updatedQuerySpec.filters) {
      updatedQuerySpec.filters = {};
    }
    
    // Handle "only show" / "just show" - set doc_types
    if (lowerInstructions.includes('only show') || lowerInstructions.includes('just show')) {
      const docTypes: string[] = [];
      
      if (lowerInstructions.includes('invoice')) {
        docTypes.push('invoice');
      }
      if (lowerInstructions.includes('product order') || lowerInstructions.includes('purchase order')) {
        docTypes.push('purchase_order');
      }
      if (lowerInstructions.includes('order')) {
        docTypes.push('order');
      }
      if (lowerInstructions.includes('email')) {
        docTypes.push('email');
      }
      if (lowerInstructions.includes('notice')) {
        docTypes.push('notice');
      }
      
      if (docTypes.length > 0) {
        updatedQuerySpec.filters.doc_types = docTypes;
      }
    }
    
    // Handle "filter out" / "exclude" - add to must_not (we'll handle this in searchService)
    if (lowerInstructions.includes('filter out') || lowerInstructions.includes('exclude')) {
      const excludedTypes: string[] = [];
      
      if (lowerInstructions.includes('court order')) {
        excludedTypes.push('court_order');
      }
      if (lowerInstructions.includes('order')) {
        excludedTypes.push('order');
      }
      
      // Store excluded types in filter_instructions for searchService to handle
      updatedQuerySpec.filter_instructions = filterInstructions;
      if (excludedTypes.length > 0) {
        // We'll need to add a must_not field or handle this in searchService
        (updatedQuerySpec.filters as any).excluded_types = excludedTypes;
      }
    }
    
    logger.info('🔄 Applied filter refinement', {
      sessionId,
      originalFilters: state.querySpec.filters,
      updatedFilters: updatedQuerySpec.filters,
      filterInstructions
    });
    
    return updatedQuerySpec;
  }
}

// Singleton instance
export const querySpecStateManager = new QuerySpecStateManager();

