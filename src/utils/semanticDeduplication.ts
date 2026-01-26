/**
 * Semantic Deduplication Utility
 * 
 * Deduplicates queries/questions based on semantic similarity
 * to avoid redundant OpenSearch calls in ACE strategy.
 */

import { embed } from '../services/aiService';
import logger from './logger';

/**
 * Calculate cosine similarity between two vectors
 */
function cosineSimilarity(vecA: number[], vecB: number[]): number {
    if (vecA.length !== vecB.length) {
        throw new Error('Vectors must have the same length');
    }

    let dotProduct = 0;
    let normA = 0;
    let normB = 0;

    for (let i = 0; i < vecA.length; i++) {
        dotProduct += vecA[i] * vecB[i];
        normA += vecA[i] * vecA[i];
        normB += vecB[i] * vecB[i];
    }

    normA = Math.sqrt(normA);
    normB = Math.sqrt(normB);

    if (normA === 0 || normB === 0) {
        return 0;
    }

    return dotProduct / (normA * normB);
}

/**
 * Deduplicate questions based on semantic similarity
 * 
 * @param questions - Array of questions to deduplicate
 * @param threshold - Similarity threshold (0-1), default 0.85
 * @returns Array of unique questions
 */
export async function deduplicateBySemanticSimilarity(
    questions: string[],
    threshold: number = 0.85
): Promise<string[]> {
    if (questions.length <= 1) {
        return questions;
    }

    logger.info('🔄 Starting semantic deduplication:', {
        totalQuestions: questions.length,
        threshold
    });

    try {
        // Generate embeddings for all questions in parallel
        const embeddingResults = await Promise.all(
            questions.map(q => embed(q))
        );

        const embeddings = embeddingResults.map(result =>
            Array.isArray(result) ? result[0].vector : result.vector
        );

        // Track which questions to keep
        const uniqueQuestions: string[] = [];
        const duplicates: Array<{ original: string; duplicate: string; similarity: number }> = [];

        // For each question, check if it's similar to already-selected questions
        for (let i = 0; i < questions.length; i++) {
            let isDuplicate = false;

            for (let j = 0; j < uniqueQuestions.length; j++) {
                const originalIndex = questions.indexOf(uniqueQuestions[j]);
                const similarity = cosineSimilarity(embeddings[i], embeddings[originalIndex]);

                if (similarity >= threshold) {
                    isDuplicate = true;
                    duplicates.push({
                        original: uniqueQuestions[j],
                        duplicate: questions[i],
                        similarity
                    });
                    break;
                }
            }

            if (!isDuplicate) {
                uniqueQuestions.push(questions[i]);
            }
        }

        logger.info('✅ Semantic deduplication complete:', {
            originalCount: questions.length,
            uniqueCount: uniqueQuestions.length,
            duplicatesRemoved: duplicates.length,
            reductionPercent: ((duplicates.length / questions.length) * 100).toFixed(1)
        });

        if (duplicates.length > 0) {
            logger.debug('🔍 Duplicates found:', duplicates.map(d => ({
                duplicate: d.duplicate.substring(0, 80),
                similarTo: d.original.substring(0, 80),
                similarity: d.similarity.toFixed(3)
            })));
        }

        return uniqueQuestions;
    } catch (error) {
        logger.error('❌ Semantic deduplication failed, returning all questions:', error);
        return questions;
    }
}

/**
 * Deduplicate questions with early exit for exhaustive queries
 * 
 * For exhaustive queries, uses a much higher threshold (0.95) since
 * we want to avoid redundant identical searches but still allow
 * different phrasings that might capture different documents.
 * 
 * @param questions - Array of questions
 * @param isExhaustive - Whether this is an exhaustive query
 * @returns Array of unique questions
 */
export async function deduplicateQuestionsForACE(
    questions: string[],
    isExhaustive: boolean
): Promise<string[]> {
    // For exhaustive queries, use very high threshold (0.95) to only remove near-identical questions
    // For non-exhaustive, use standard threshold (0.85) to remove similar variations
    const threshold = isExhaustive ? 0.95 : 0.85;

    logger.info('🔄 Deduplicating ACE questions:', {
        isExhaustive,
        threshold,
        questionCount: questions.length
    });

    const unique = await deduplicateBySemanticSimilarity(questions, threshold);

    if (unique.length < questions.length) {
        logger.info(`✅ Removed ${questions.length - unique.length} redundant ACE questions (saved ${questions.length - unique.length} OpenSearch calls)`);
    }

    return unique;
}
