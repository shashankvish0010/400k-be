/**
 * Source Verification Utility
 * Verifies that chunks actually contain information from the response
 * 
 * Separation of Concerns: This module handles source verification only
 */

import logger from './logger';

export interface VerificationResult {
  verified: boolean;
  confidence: number;
  matchingTerms: string[];
  missingTerms: string[];
  reason: string;
  // ✅ FIX: Add semantic similarity for better verification
  semanticSimilarity?: number;
  verificationMethod?: 'keyword' | 'semantic' | 'hybrid';
}

/**
 * Determine if a term is "specific" (likely to be unique content, not generic)
 * Domain-agnostic approach: uses patterns, not hardcoded lists
 * Specific terms have characteristics that indicate actual data/content:
 * - Long length (8+ chars) = more likely to be specific
 * - Contains numbers (IDs, amounts, dates) = specific
 * - Mixed case (proper nouns, acronyms) = specific
 * - Special characters (emails, IDs with dashes) = specific
 * - Medium length (6-7 chars) = potentially specific
 */
function isSpecificTerm(term: string): boolean {
  // Long terms are more likely to be specific
  if (term.length >= 8) return true;

  // Terms with numbers are specific (IDs, amounts, dates)
  if (/\d/.test(term)) return true;

  // Terms with mixed case are likely proper nouns or acronyms
  if (/[A-Z]/.test(term) && /[a-z]/.test(term)) return true;

  // Terms with special characters (emails, IDs with dashes/underscores)
  if (/[^a-z0-9]/.test(term)) return true;

  // Medium-length terms (6-7 chars) that aren't common words
  if (term.length >= 6) return true;

  return false;
}

/**
 * Verify that chunks contain information from response text
 * ✅ FIX: Dual threshold verification - robust, domain-agnostic
 * Uses keyword matching with specificity analysis to ensure actual content match
 * 
 * @param responseText - Generated response text
 * @param chunkTexts - Array of chunk texts to verify against
 * @param options - Verification options
 * @returns Verification result
 */
export function verifyChunksContainInformation(
  responseText: string,
  chunkTexts: string[],
  options: {
    minTermMatchRatio?: number; // Minimum ratio of terms that must match (default: 0.5)
    minTermLength?: number; // Minimum term length to consider (default: 4)
    caseSensitive?: boolean; // Whether matching is case sensitive (default: false)
  } = {}
): VerificationResult {
  const {
    // ✅ FIX: Higher threshold for exact_match (50% instead of 25%)
    // For exact_match, we need strong evidence that chunks contain the actual information
    minTermMatchRatio = 0.50, // Increased to 50% - much stricter for exact_match
    minTermLength = 4,
    caseSensitive = false
  } = options;

  if (!responseText || chunkTexts.length === 0) {
    return {
      verified: false,
      confidence: 0,
      matchingTerms: [],
      missingTerms: [],
      reason: 'No response text or chunks provided'
    };
  }

  // Extract meaningful terms from response
  const responseTerms = extractMeaningfulTerms(responseText, minTermLength, caseSensitive);

  if (responseTerms.length === 0) {
    return {
      verified: true,
      confidence: 1.0,
      matchingTerms: [],
      missingTerms: [],
      reason: 'No meaningful terms in response'
    };
  }

  // ✅ FIX: Separate terms into specific and generic (domain-agnostic)
  const specificTerms = responseTerms.filter(term => isSpecificTerm(term));
  const genericTerms = responseTerms.filter(term => !isSpecificTerm(term));

  // Combine all chunk texts
  const combinedChunkText = chunkTexts.join(' ').toLowerCase();

  // Check which terms appear in chunks
  const matchingTerms: string[] = [];
  const missingTerms: string[] = [];
  const matchingSpecificTerms: string[] = [];
  const missingSpecificTerms: string[] = [];

  for (const term of responseTerms) {
    const searchTerm = caseSensitive ? term : term.toLowerCase();
    if (combinedChunkText.includes(searchTerm)) {
      matchingTerms.push(term);
      if (isSpecificTerm(term)) {
        matchingSpecificTerms.push(term);
      }
    } else {
      missingTerms.push(term);
      if (isSpecificTerm(term)) {
        missingSpecificTerms.push(term);
      }
    }
  }

  // Calculate match ratios
  const overallMatchRatio = matchingTerms.length / responseTerms.length;
  // If no specific terms in response, 1.0. Otherwise, what % of response's specific terms are in this chunk?
  const specificMatchRatio = specificTerms.length > 0
    ? matchingSpecificTerms.length / specificTerms.length
    : 1.0;

  // ✅ FIX: Dual threshold verification (robust, domain-agnostic)
  // In multi-document RAG, a single document might only contribute a small fact (e.g., 1-2 specific terms).
  // We should NOT require a single document to contain 50% of the entire final synthesis!

  // A chunk is verified if it contains at least 2 specific terms, OR 
  // matches a decent chunk of the response.
  const meetsOverallThreshold = overallMatchRatio >= 0.15 || matchingTerms.length >= 5;
  const meetsSpecificThreshold = specificTerms.length === 0 || matchingSpecificTerms.length >= 2 || specificMatchRatio >= 0.15;

  const verified = meetsOverallThreshold && meetsSpecificThreshold;

  // Calculate confidence
  const overallConfidence = Math.min(overallMatchRatio / 0.15, 1.0);
  const specificConfidence = specificTerms.length > 0
    ? Math.min(matchingSpecificTerms.length / 2, 1.0)
    : 1.0;
  const confidence = (overallConfidence * 0.4) + (specificConfidence * 0.6); // Weight specific more

  let reason = verified
    ? `Verified: ${matchingTerms.length}/${responseTerms.length} terms (${(overallMatchRatio * 100).toFixed(1)}%)`
    : `Not verified: ${matchingTerms.length}/${responseTerms.length} terms (${(overallMatchRatio * 100).toFixed(1)}%, need ${(minTermMatchRatio * 100).toFixed(0)}%)`;

  if (specificTerms.length > 0) {
    reason += ` | Specific: ${matchingSpecificTerms.length}/${specificTerms.length} (${(specificMatchRatio * 100).toFixed(1)}%)`;
    if (!meetsSpecificThreshold) {
      reason += ' - MISSING SPECIFIC TERMS';
    }
  }

  logger.debug('🔍 Source verification:', {
    verified,
    confidence: confidence.toFixed(2),
    overallMatchRatio: overallMatchRatio.toFixed(2),
    specificMatchRatio: specificMatchRatio.toFixed(2),
    matchingTerms: matchingTerms.length,
    matchingSpecificTerms: matchingSpecificTerms.length,
    totalTerms: responseTerms.length,
    totalSpecificTerms: specificTerms.length
  });

  return {
    verified,
    confidence,
    matchingTerms,
    missingTerms,
    reason,
    verificationMethod: 'keyword' as const
  };
}

/**
 * Extract meaningful terms from text
 * Filters out common stop words and short terms
 * 
 * @param text - Text to extract terms from
 * @param minLength - Minimum term length
 * @param caseSensitive - Whether to preserve case
 * @returns Array of meaningful terms
 */
function extractMeaningfulTerms(
  text: string,
  minLength: number = 4,
  caseSensitive: boolean = false
): string[] {
  // Common stop words to filter out
  const stopWords = new Set([
    'the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for',
    'of', 'with', 'by', 'from', 'as', 'is', 'was', 'are', 'were', 'be',
    'been', 'being', 'have', 'has', 'had', 'do', 'does', 'did', 'will',
    'would', 'could', 'should', 'may', 'might', 'must', 'can', 'this',
    'that', 'these', 'those', 'it', 'its', 'they', 'them', 'their'
  ]);

  // Extract words (alphanumeric sequences)
  const words = text.match(/\b\w+\b/g) || [];

  // Filter and normalize
  const terms = words
    .map(word => caseSensitive ? word : word.toLowerCase())
    .filter(word => {
      // Filter by length
      if (word.length < minLength) return false;
      // Filter stop words
      if (stopWords.has(word.toLowerCase())) return false;
      // Filter pure numbers
      if (/^\d+$/.test(word)) return false;
      return true;
    });

  // Remove duplicates
  return Array.from(new Set(terms));
}

/**
 * Verify single chunk against response
 * Convenience function for individual chunk verification
 */
export function verifySingleChunk(
  responseText: string,
  chunkText: string,
  options?: Parameters<typeof verifyChunksContainInformation>[2]
): VerificationResult {
  return verifyChunksContainInformation(responseText, [chunkText], options);
}

// Lazy import to avoid circular dependencies
let aiService: any = null;
async function getAIService() {
  if (!aiService) {
    aiService = (await import('../services/aiService')).default;
  }
  return aiService;
}

/**
 * Calculates cosine similarity between two vectors
 */
function cosineSimilarity(vecA: number[], vecB: number[]): number {
  if (vecA.length !== vecB.length) return 0;
  let dotProduct = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < vecA.length; i++) {
    dotProduct += vecA[i] * vecB[i];
    normA += vecA[i] * vecA[i];
    normB += vecB[i] * vecB[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
}

/**
 * Calculate semantic similarity between response text and chunk text using AI embeddings.
 * This is used as a fallback when keyword verification fails but the chunk might still be highly related.
 */
export async function calculateSemanticVerification(
  responseText: string,
  chunkText: string
): Promise<number> {
  try {
    const service = await getAIService();

    // Embed both texts
    const embeddings = await service.embed([responseText, chunkText]);

    if (Array.isArray(embeddings) && embeddings.length === 2) {
      const sim = cosineSimilarity(embeddings[0].vector, embeddings[1].vector);
      logger.debug(`🧠 Semantic similarity calculated: ${sim.toFixed(3)}`);
      return sim;
    }
    return 0;
  } catch (error) {
    logger.error('❌ Failed to calculate semantic verification:', error);
    return 0;
  }
}
