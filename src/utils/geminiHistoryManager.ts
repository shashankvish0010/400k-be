/**
 * Gemini History Manager
 * 
 * Smart history selection for Gemini chat sessions
 * Reuses token counting utilities from contextWindowManager
 */

import { countTokens, calculateAvailableTokens, getGeminiReservedTokens } from './contextWindowManager';
import logger from './logger';

export interface HistorySelectionResult {
  history: any[];
  useChatSession: boolean;
  reason: string;
  stats: {
    totalMessages: number;
    selectedHistoryMessages: number;
    currentMessageTokens: number;
    estimatedHistoryTokens: number;
    totalPayloadTokens: number;
  };
}

/**
 * Select optimal history for Gemini chat session
 * 
 * Uses token-based limits to determine whether to use chat session or generateContent
 * Prioritizes recent messages while staying within model token limits
 * 
 * @param geminiMessages - Array of Gemini-formatted messages
 * @param currentMessageTokens - Pre-calculated token count for current message (optional)
 * @param model - Model name for token limit calculation
 * @returns History selection result with decision and stats
 */
export function selectOptimalHistory(
  geminiMessages: any[],
  currentMessageTokens: number | undefined,
  model: string
): HistorySelectionResult {
  // If only one message, no history needed
  if (geminiMessages.length <= 1) {
    return {
      history: [],
      useChatSession: false,
      reason: 'single_message',
      stats: {
        totalMessages: geminiMessages.length,
        selectedHistoryMessages: 0,
        currentMessageTokens: currentMessageTokens || 0,
        estimatedHistoryTokens: 0,
        totalPayloadTokens: currentMessageTokens || 0
      }
    };
  }

  const historyMessages = geminiMessages.slice(0, -1);
  const lastMessage = geminiMessages[geminiMessages.length - 1];
  
  // Calculate tokens for current message
  const currentTokens = currentMessageTokens || countTokens(lastMessage.parts[0]?.text || '');
  
  // Check if current message is too large for chat session
  const MAX_CURRENT_MESSAGE_TOKENS = 50000; // 50k tokens threshold
  if (currentTokens > MAX_CURRENT_MESSAGE_TOKENS) {
    logger.info('📊 Gemini history selection: current message too large, using generateContent', {
      currentTokens,
      threshold: MAX_CURRENT_MESSAGE_TOKENS
    });
    return {
      history: [],
      useChatSession: false,
      reason: 'current_message_too_large',
      stats: {
        totalMessages: geminiMessages.length,
        selectedHistoryMessages: 0,
        currentMessageTokens: currentTokens,
        estimatedHistoryTokens: 0,
        totalPayloadTokens: currentTokens
      }
    };
  }

  // Get model token limit
  const maxContextTokens = calculateAvailableTokens(model) + getGeminiReservedTokens();
  const reservedTokens = getGeminiReservedTokens();
  
  // Calculate available tokens for history
  const availableHistoryTokens = maxContextTokens - currentTokens - reservedTokens;
  
  if (availableHistoryTokens <= 0) {
    // Current message + reserves exceed limit, use generateContent
    return {
      history: [],
      useChatSession: false,
      reason: 'insufficient_tokens_for_history',
      stats: {
        totalMessages: geminiMessages.length,
        selectedHistoryMessages: 0,
        currentMessageTokens: currentTokens,
        estimatedHistoryTokens: 0,
        totalPayloadTokens: currentTokens
      }
    };
  }

  // Select history messages from most recent to oldest, staying within token limit
  const selectedHistory: any[] = [];
  let totalHistoryTokens = 0;
  
  // Start from most recent history messages (reverse order)
  for (let i = historyMessages.length - 1; i >= 0; i--) {
    const msg = historyMessages[i];
    const msgText = msg.parts?.[0]?.text || '';
    const msgTokens = countTokens(msgText);
    
    if (totalHistoryTokens + msgTokens <= availableHistoryTokens) {
      selectedHistory.unshift(msg); // Add to beginning to maintain order
      totalHistoryTokens += msgTokens;
    } else {
      // Can't fit more messages
      break;
    }
  }

  // Decision logic:
  // 1. If we have significant history (>5 messages or >10k tokens), use chat session
  // 2. If history is small, use generateContent (simpler, more efficient)
  // 3. If total payload is very large (>100k tokens), prefer generateContent
  
  const totalPayloadTokens = totalHistoryTokens + currentTokens;
  const hasSignificantHistory = selectedHistory.length > 5 || totalHistoryTokens > 10000;
  const isVeryLargePayload = totalPayloadTokens > 100000;

  if (isVeryLargePayload) {
    // For very large payloads, generateContent is more efficient
    logger.info('📊 Gemini history selection: very large payload, using generateContent', {
      totalPayloadTokens,
      threshold: 100000
    });
    return {
      history: [],
      useChatSession: false,
      reason: 'payload_too_large',
      stats: {
        totalMessages: geminiMessages.length,
        selectedHistoryMessages: selectedHistory.length,
        currentMessageTokens: currentTokens,
        estimatedHistoryTokens: totalHistoryTokens,
        totalPayloadTokens
      }
    };
  }

  if (hasSignificantHistory && selectedHistory.length > 0) {
    logger.info('📊 Gemini history selection: using chat session with optimal history', {
      selectedHistoryMessages: selectedHistory.length,
      totalHistoryMessages: historyMessages.length,
      historyTokens: totalHistoryTokens,
      currentTokens,
      totalPayloadTokens
    });
    return {
      history: selectedHistory,
      useChatSession: true,
      reason: 'optimal_chat_session',
      stats: {
        totalMessages: geminiMessages.length,
        selectedHistoryMessages: selectedHistory.length,
        currentMessageTokens: currentTokens,
        estimatedHistoryTokens: totalHistoryTokens,
        totalPayloadTokens
      }
    };
  }

  // Small history - use generateContent for simplicity
  logger.info('📊 Gemini history selection: small history, using generateContent', {
    selectedHistoryMessages: selectedHistory.length,
    historyTokens: totalHistoryTokens
  });
  return {
    history: [],
    useChatSession: false,
    reason: 'small_history',
    stats: {
      totalMessages: geminiMessages.length,
      selectedHistoryMessages: selectedHistory.length,
      currentMessageTokens: currentTokens,
      estimatedHistoryTokens: totalHistoryTokens,
      totalPayloadTokens
    }
  };
}

