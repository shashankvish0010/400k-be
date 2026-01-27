/**
 * Gemini Model Fallback Utility
 * 
 * Implements intelligent model and API key fallback for Gemini API calls.
 * Handles rate limits (429), service unavailability (503), and other transient errors
 * by falling back through a chain of models: gemini-3-flash-preview -> gemini-2.5-flash -> gemini-2.5-flash-lite
 * 
 * Strategy:
 * 1. Start with gemini-3-flash-preview (default) with primary API keys
 * 2. On error, try GEMINI_API_KEY_BACKUP keys with the same model (fresh key from pool)
 * 3. If errors persist, switch to gemini-2.5-flash with backup keys
 * 4. If errors still persist, switch to gemini-2.5-flash-lite with backup keys
 * 
 * This ensures isolated fallback for master-slave operations where one failed slave
 * should not interrupt others.
 */

import logger from './logger';
import { getKeyPool, switchToBackupCluster, switchToPrimaryCluster, getCurrentCluster, hasBackupCluster } from './geminiKeyPool';

/**
 * Model fallback chain in priority order
 */
export const GEMINI_MODEL_CHAIN = [
  'gemini-3-flash-preview',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite'
] as const;

export type GeminiModel = typeof GEMINI_MODEL_CHAIN[number];

/**
 * Fallback state for a single request
 */
export interface FallbackState {
  currentModelIndex: number;
  triedPrimaryKeys: boolean;
  triedBackupKeys: boolean;
  originalModel?: string;
}

/**
 * Create initial fallback state for a request
 */
export function createFallbackState(originalModel?: string): FallbackState {
  // Find the model in the chain, default to first (gemini-3-flash-preview)
  const modelIndex = originalModel && GEMINI_MODEL_CHAIN.includes(originalModel as GeminiModel)
    ? GEMINI_MODEL_CHAIN.indexOf(originalModel as GeminiModel)
    : 0;

  return {
    currentModelIndex: modelIndex,
    triedPrimaryKeys: false,
    triedBackupKeys: false,
    originalModel: originalModel || GEMINI_MODEL_CHAIN[0]
  };
}

/**
 * Check if an error is fallbackable (429, 503, 5xx, timeout, Service Unavailable)
 */
export function isFallbackableError(error: any): boolean {
  const errorMessage = error?.message || String(error) || '';

  return (
    errorMessage.includes('429') ||
    errorMessage.includes('503') ||
    errorMessage.includes('500') ||
    errorMessage.includes('502') ||
    errorMessage.includes('504') ||
    errorMessage.includes('Service Unavailable') ||
    errorMessage.includes('overloaded') ||
    errorMessage.includes('The model is overloaded') ||
    errorMessage.includes('rate limit') ||
    errorMessage.includes('quota') ||
    errorMessage.includes('Too Many Requests') ||
    errorMessage.includes('timeout')
  );
}

/**
 * Get the next fallback strategy (model + key cluster combination)
 * Returns null if all strategies have been exhausted
 * 
 * NEW STRATEGY (Model-First):
 * 1. Try next model in chain with current key cluster
 * 2. If all models tried with current cluster, switch cluster and restart chain
 */
export function getNextFallbackStrategy(state: FallbackState): { model: GeminiModel; useBackupKeys: boolean } | null {
  // Try to find if there's a next model in the chain
  if (state.currentModelIndex < GEMINI_MODEL_CHAIN.length - 1) {
    return {
      model: GEMINI_MODEL_CHAIN[state.currentModelIndex + 1],
      useBackupKeys: state.triedBackupKeys // Stay on current key cluster
    };
  }

  // If we've reached the end of the model chain for primary keys, 
  // and we haven't tried backup keys yet, switch to backup keys and restart model chain
  if (!state.triedBackupKeys && hasBackupCluster()) {
    return {
      model: GEMINI_MODEL_CHAIN[0], // Start over with first model
      useBackupKeys: true
    };
  }

  // All strategies exhausted
  return null;
}

/**
 * Update fallback state after trying a strategy
 */
export function updateFallbackState(
  state: FallbackState,
  targetModel: GeminiModel,
  useBackupKeys: boolean
): FallbackState {
  const newState = { ...state };

  if (useBackupKeys) {
    newState.triedBackupKeys = true;
  } else {
    newState.triedPrimaryKeys = true;
  }

  // Set the index of the model we are switching to
  const newIndex = GEMINI_MODEL_CHAIN.indexOf(targetModel);
  if (newIndex !== -1) {
    newState.currentModelIndex = newIndex;
  }

  return newState;
}

/**
 * Prepare key pool for the current strategy
 * Switches to backup cluster if needed, returns to primary if switching back
 */
export function prepareKeyPoolForStrategy(useBackupKeys: boolean, previousWasBackup: boolean): void {
  if (useBackupKeys && !previousWasBackup) {
    // Switch to backup cluster
    const switched = switchToBackupCluster();
    if (switched) {
      logger.info('🔄 Switched to backup API key cluster for model fallback');
    }
  } else if (!useBackupKeys && previousWasBackup) {
    // Switch back to primary cluster
    const switched = switchToPrimaryCluster();
    if (switched) {
      logger.info('✅ Switched back to primary API key cluster');
    }
  }
}

/**
 * Get current model from state
 */
export function getCurrentModel(state: FallbackState): GeminiModel {
  return GEMINI_MODEL_CHAIN[state.currentModelIndex];
}

/**
 * Log fallback attempt
 */
export function logFallbackAttempt(
  state: FallbackState,
  strategy: { model: GeminiModel; useBackupKeys: boolean },
  errorMessage: string
): void {
  const isModelSwitch = strategy.model !== getCurrentModel(state);
  const isKeySwitch = strategy.useBackupKeys !== (getCurrentCluster() === 'backup');

  if (isModelSwitch) {
    logger.warn(`🔄 Model fallback: Switching from ${getCurrentModel(state)} to ${strategy.model} due to: ${errorMessage.substring(0, 100)}`);
  } else if (isKeySwitch) {
    logger.warn(`🔄 Key fallback: Switching to ${strategy.useBackupKeys ? 'backup' : 'primary'} API keys for ${strategy.model} due to: ${errorMessage.substring(0, 100)}`);
  }
}
