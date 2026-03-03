import fetch from 'node-fetch';
import logger from '../../utils/logger';

// Get your Jina AI API key for free: https://jina.ai/?sui=apikey
const JINA_API_KEY = process.env.JINA_API_KEY || '';
const JINA_API_URL = 'https://api.jina.ai/v1';

export interface JinaRerankRequest {
    model: string;
    query: string;
    documents: string[];
    top_n?: number;
    return_documents?: boolean;
    truncate?: boolean;
    max_tokens_per_doc?: number;
}

export interface JinaRerankResponse {
    model: string;
    results: {
        index: number;
        document?: {
            text: string;
        };
        relevance_score: number;
    }[];
    usage: {
        total_tokens: number;
        prompt_tokens: number;
    };
}

export const jinaAdapter = {
    /**
     * Reranks a list of documents based on a query using Jina AI's Reranker API.
     * 
     * @param query The search query string.
     * @param documents An array of document texts to rerank.
     * @param model The Jina reranker model to use (default: jina-reranker-v3)
     * @param topN Optional number of top results to return.
     * @returns A promise that resolves to the Jina API response.
     */
    async rerank(
        query: string,
        documents: string[],
        model: string = 'jina-reranker-v3',
        topN?: number
    ): Promise<JinaRerankResponse> {
        if (!JINA_API_KEY) {
            logger.warn('⚠️ JINA_API_KEY is not set. Reranking might fail or be rejected.');
        }

        if (!documents || documents.length === 0) {
            return {
                model,
                results: [],
                usage: { total_tokens: 0, prompt_tokens: 0 }
            };
        }

        const requestBody: JinaRerankRequest = {
            model,
            query,
            documents,
            return_documents: false, // We only need indices and scores
            truncate: true // Prevents API errors if a document exceeds token limits
        };

        if (topN) {
            requestBody.top_n = topN;
        }

        try {
            const startTime = Date.now();
            const response = await fetch(`${JINA_API_URL}/rerank`, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${JINA_API_KEY}`,
                    'Content-Type': 'application/json',
                    'Accept': 'application/json'
                },
                body: JSON.stringify(requestBody)
            });

            if (!response.ok) {
                const errorText = await response.text();
                throw new Error(`Jina API error: ${response.status} - ${errorText}`);
            }

            const data = await response.json() as JinaRerankResponse;
            const latency = Date.now() - startTime;

            logger.info('✅ Jina Rerank successful:', {
                model: data.model,
                inputDocuments: documents.length,
                returnedResults: data.results.length,
                latencyMs: latency,
                tokensUsed: data.usage?.total_tokens
            });

            return data;
        } catch (error) {
            logger.error('❌ Jina Rerank failed:', error);
            throw error;
        }
    }
};
