/**
 * Budget Manager
 * 
 * Enforces per-request budgets for LLM calls to prevent cost overruns
 * Implements the cost control recommendations from the cost analysis
 */

import { countTokens } from './contextWindowManager';
import { estimateCostBeforeCall } from '../services/monitoringService';
import logger from './logger';

/**
 * Budget configuration for LLM requests
 */
export interface BudgetConfig {
  maxCostPerRequest?: number;        // Maximum cost per request in USD (e.g., 0.50)
  maxTokensPerRequest?: number;      // Maximum total tokens per request
  maxLLMCallsPerRequest?: number;    // Maximum number of LLM calls per request
  maxLatencyMs?: number;             // Maximum latency per request in milliseconds
}

/**
 * Default budget configuration
 * These are conservative defaults - adjust based on your use case
 */
export const DEFAULT_BUDGET: BudgetConfig = {
  maxCostPerRequest: 0.50,           // $0.50 per request max
  maxTokensPerRequest: 500000,       // 500k tokens max
  maxLLMCallsPerRequest: 8,          // 8 LLM calls max
  maxLatencyMs: 30000                // 30 seconds max
};

/**
 * Request budget tracker
 * Tracks cumulative costs and usage for a single request
 */
export class RequestBudgetTracker {
  private totalCost: number = 0;
  private totalTokens: number = 0;
  private llmCallCount: number = 0;
  private startTime: number;
  private config: BudgetConfig;

  constructor(config: BudgetConfig = DEFAULT_BUDGET) {
    this.config = { ...DEFAULT_BUDGET, ...config };
    this.startTime = Date.now();
  }

  /**
   * Check if a proposed LLM call would exceed budget
   * Returns true if call should proceed, false if budget exceeded
   */
  canMakeCall(
    estimatedInputTokens: number,
    estimatedOutputTokens: number,
    model: string
  ): { allowed: boolean; reason?: string; estimatedCost?: number } {
    // Check LLM call count limit
    if (this.config.maxLLMCallsPerRequest && this.llmCallCount >= this.config.maxLLMCallsPerRequest) {
      return {
        allowed: false,
        reason: `Maximum LLM calls per request (${this.config.maxLLMCallsPerRequest}) exceeded`
      };
    }

    // Check token limit
    const totalTokensAfter = this.totalTokens + estimatedInputTokens + estimatedOutputTokens;
    if (this.config.maxTokensPerRequest && totalTokensAfter > this.config.maxTokensPerRequest) {
      return {
        allowed: false,
        reason: `Maximum tokens per request (${this.config.maxTokensPerRequest}) would be exceeded`
      };
    }

    // Check cost limit
    const costEstimate = estimateCostBeforeCall(
      estimatedInputTokens,
      estimatedOutputTokens,
      model,
      this.config.maxCostPerRequest
    );

    const totalCostAfter = this.totalCost + costEstimate.estimatedCost;
    if (this.config.maxCostPerRequest && totalCostAfter > this.config.maxCostPerRequest) {
      return {
        allowed: false,
        reason: `Maximum cost per request ($${this.config.maxCostPerRequest}) would be exceeded. Estimated: $${totalCostAfter.toFixed(4)}`,
        estimatedCost: costEstimate.estimatedCost
      };
    }

    // Check latency limit
    const elapsed = Date.now() - this.startTime;
    if (this.config.maxLatencyMs && elapsed > this.config.maxLatencyMs) {
      return {
        allowed: false,
        reason: `Maximum latency (${this.config.maxLatencyMs}ms) exceeded. Elapsed: ${elapsed}ms`
      };
    }

    return {
      allowed: true,
      estimatedCost: costEstimate.estimatedCost
    };
  }

  /**
   * Record an LLM call after it completes
   */
  recordCall(
    inputTokens: number,
    outputTokens: number,
    actualCost: number
  ): void {
    this.llmCallCount += 1;
    this.totalTokens += inputTokens + outputTokens;
    this.totalCost += actualCost;

    logger.debug('💰 Budget tracker updated:', {
      calls: this.llmCallCount,
      tokens: this.totalTokens,
      cost: `$${this.totalCost.toFixed(4)}`,
      elapsed: `${Date.now() - this.startTime}ms`
    });
  }

  /**
   * Get current budget status
   */
  getStatus(): {
    totalCost: number;
    totalTokens: number;
    llmCallCount: number;
    elapsedMs: number;
    remainingBudget?: number;
    remainingTokens?: number;
    remainingCalls?: number;
  } {
    return {
      totalCost: this.totalCost,
      totalTokens: this.totalTokens,
      llmCallCount: this.llmCallCount,
      elapsedMs: Date.now() - this.startTime,
      remainingBudget: this.config.maxCostPerRequest 
        ? this.config.maxCostPerRequest - this.totalCost 
        : undefined,
      remainingTokens: this.config.maxTokensPerRequest
        ? this.config.maxTokensPerRequest - this.totalTokens
        : undefined,
      remainingCalls: this.config.maxLLMCallsPerRequest
        ? this.config.maxLLMCallsPerRequest - this.llmCallCount
        : undefined
    };
  }

  /**
   * Check if budget is exhausted
   */
  isBudgetExhausted(): boolean {
    const status = this.getStatus();
    
    if (this.config.maxCostPerRequest && status.totalCost >= this.config.maxCostPerRequest) {
      return true;
    }
    if (this.config.maxTokensPerRequest && status.totalTokens >= this.config.maxTokensPerRequest) {
      return true;
    }
    if (this.config.maxLLMCallsPerRequest && status.llmCallCount >= this.config.maxLLMCallsPerRequest) {
      return true;
    }
    if (this.config.maxLatencyMs && status.elapsedMs >= this.config.maxLatencyMs) {
      return true;
    }
    
    return false;
  }
}

/**
 * Estimate tokens in messages before making LLM call
 */
export function estimateTokensInMessages(messages: Array<{ content: string }>): number {
  let totalTokens = 0;
  for (const msg of messages) {
    if (msg.content) {
      totalTokens += countTokens(msg.content);
    }
  }
  return totalTokens;
}

/**
 * Estimate output tokens (conservative estimate)
 */
export function estimateOutputTokens(maxTokens?: number): number {
  // If maxTokens is specified, use 75% as conservative estimate
  if (maxTokens) {
    return Math.floor(maxTokens * 0.75);
  }
  // Default: estimate 2-4k tokens for typical responses
  return 3000;
}

/**
 * Create a budget tracker for a request
 */
export function createBudgetTracker(config?: BudgetConfig): RequestBudgetTracker {
  return new RequestBudgetTracker(config);
}



