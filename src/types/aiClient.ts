/**
 * AI Client Type Definitions
 * 
 * Type definitions for multi-model AI client architecture
 */

/**
 * Supported AI client types
 */
export type AIClientType = 'gpt' | 'gemini' | 'claude' | 'minimax';

/**
 * AI Client Configuration
 */
export interface AIClientConfig {
  type: AIClientType;
  apiKey: string;
  baseUrl?: string;
  defaultModel?: string;
}

/**
 * GPT Client Configuration
 */
export interface GPTClientConfig {
  apiKey: string;
  baseUrl?: string;
  defaultModel?: string;
}

/**
 * Gemini Client Configuration
 */
export interface GeminiClientConfig {
  apiKey: string;
  model?: string;
}

/**
 * Claude Client Configuration
 */
export interface ClaudeClientConfig {
  apiKey: string;
  model?: string;
  timeout?: number;
}

/**
 * Client factory interface
 */
export interface AIClientFactory {
  getClient(): Promise<import('../services/aiService').AIProviderAdapter>;
}


