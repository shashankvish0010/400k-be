/**
 * RLM Types
 * 
 * Type definitions for Recursive Language Model (RLM) implementation
 * Based on research paper: https://arxiv.org/html/2512.24601v1
 * 
 * RLM treats prompts as external environment variables and uses recursive
 * sub-calls with smaller models for task decomposition.
 */

import { SearchResult } from '../services/searchService';


/**
 * RLM Context - State management for the RLM process
 */
export interface RLMContext {
    /** Context data (document chunks) - abstractly available to tools */
    contextData: SearchResult[];

    /** Context metadata for efficient access */
    contextMetadata: {
        totalChunks: number;
        totalCharacters: number;
        chunkLengths: number[];
        documentIds: string[];
    };

    /** Variables/Memory store for the RLM session */
    memory: Map<string, any>;

    /** Execution history */
    executionHistory: RLMExecutionStep[];

    /** Current iteration number */
    iteration: number;

    /** Session ID */
    sessionId: string;

    /** IDs of chunks accessed/used */
    usedChunkIds: Set<string>;
}

/**
 * Single execution step in RLM process
 */
export interface RLMExecutionStep {
    stepNumber: number;
    stepType: 'TOOL_CALL' | 'SUB_LLM_CALL' | 'FINAL_ANSWER' | 'REASONING';

    // For Tool Calls
    toolCalls?: RLMToolCall[];
    toolOutputs?: any[];

    // For Sub-LLM calls (legacy/direct)
    subLLMQuery?: string;
    subLLMResponse?: string;

    // For Reasoning/Thoughts
    thought?: string;

    // Common
    timestamp: Date;
    tokensUsed?: {
        input: number;
        output: number;
    };
    model?: string;
}

/**
 * Definition of a Tool available to the RLM
 */
export interface RLMToolDefinition {
    name: string;
    description: string;
    parameters: {
        type: string;
        properties: Record<string, any>;
        required?: string[];
    };
}

/**
 * A specific call to a tool
 */
export interface RLMToolCall {
    id: string;
    name: string;
    arguments: Record<string, any>;
}

/**
 * Result of a tool execution
 */
export interface ToolExecutionResult {
    toolCallId: string;
    output: string;
    error?: string;
    metadata?: any;
}

/**
 * Sub-LLM call configuration
 */
export interface SubLLMCall {
    query: string;
    context: string;
    model: string;
    maxTokens: number;
    temperature: number;
}

/**
 * Sub-LLM response
 */
export interface SubLLMResponse {
    response: string;
    tokensUsed: {
        input: number;
        output: number;
    };
    model: string;
    latency: number;
}

/**
 * RLM final result
 */
export interface RLMResult {
    finalAnswer: string;
    rootModel: string;
    subModel: string;
    context: RLMContext;
    totalIterations: number;
    totalSubCalls: number;
    cost: {
        rootLLMCost: number;
        subLLMCost: number;
        totalCost: number;
    };
    tokens: {
        rootLLMTokens: { input: number; output: number };
        subLLMTokens: { input: number; output: number };
        totalTokens: number;
    };
    processingTime: number;
    usedChunkIds: string[];
}

/**
 * RLM configuration options
 */
export interface RLMConfig {
    rootModel: string;
    subModel: string;
    maxIterations: number;
    maxSubCalls: number;
    maxProcessingTime: number;
    subLLMContextSize: number;
    verbose: boolean;
    tenantId?: string;
}

/**
 * RLM strategy type
 */
export type RLMStrategy =
    | 'CHUNK_BY_DOCUMENT'
    | 'CHUNK_BY_SIZE'
    | 'CHUNK_BY_SEMANTIC'
    | 'ITERATIVE_SEARCH'
    | 'HIERARCHICAL_SUMMARY';

/**
 * RLM task decomposition plan
 */
export interface RLMDecompositionPlan {
    strategy: RLMStrategy;
    reasoning: string;
    chunkSize?: number;
    expectedSubCalls: number;
    estimatedCost: number;
}

