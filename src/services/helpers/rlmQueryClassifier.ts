import logger from '../../utils/logger';
import {
    QueryType,
    QueryClassification,
    LegalContext,
    OutputFormat
} from './rlmPersonaTypes';

/**
 * Query Classifier - Analyzes user queries to determine type, complexity, and requirements
 */
export class QueryClassifier {
    /**
     * Classify a user query
     */
    static classify(userQuery: string): QueryClassification {
        const queryLower = userQuery.toLowerCase();

        // Determine query type
        const queryType = this.determineQueryType(queryLower);

        // Determine complexity (1-4)
        const complexity = this.determineComplexity(queryLower, queryType);

        // Determine legal context
        const legalContext = this.determineLegalContext(queryLower);

        // Determine expected output format
        const expectedOutput = this.determineOutputFormat(queryLower, queryType);

        // Calculate confidence
        const confidence = this.calculateConfidence(queryLower, queryType);

        // Generate reasoning
        const reasoning = this.generateReasoning(queryType, complexity, legalContext);

        const classification: QueryClassification = {
            queryType,
            complexity: complexity as 1 | 2 | 3 | 4,
            legalContext,
            expectedOutput,
            confidence,
            reasoning
        };

        logger.info('🔍 Query classified', {
            queryType,
            complexity,
            legalContext,
            expectedOutput,
            confidence
        });

        return classification;
    }

    /**
     * Determine query type based on patterns
     */
    private static determineQueryType(queryLower: string): QueryType {
        // Existence queries
        if (
            /\b(is there|does|do|exists?|any|have)\b/.test(queryLower) &&
            /\bdocuments?\b/.test(queryLower) &&
            !/\b(extract|list|show|provide|find|get)\b/.test(queryLower)
        ) {
            return QueryType.EXISTENCE;
        }

        // Extraction queries
        if (
            /\b(extract|find|get|list|provide|show|identify|locate)\b/.test(queryLower) &&
            /\b(number|date|amount|price|quantity|name|id|po|invoice)\b/.test(queryLower)
        ) {
            return QueryType.EXTRACTION;
        }

        // Comparison queries
        if (/\b(compare|difference|versus|vs|between)\b/.test(queryLower)) {
            return QueryType.COMPARISON;
        }

        // Summary queries
        if (/\b(summarize|summary|overview|brief|outline)\b/.test(queryLower)) {
            return QueryType.SUMMARY;
        }

        // Analysis queries (default for complex patterns)
        if (
            /\b(analyze|trend|pattern|correlation|relationship)\b/.test(queryLower) ||
            /\b(how many|count|total|average|calculate)\b/.test(queryLower)
        ) {
            return QueryType.ANALYSIS;
        }

        // Default to extraction if contains "find" or similar
        if (/\b(find|search|look for)\b/.test(queryLower)) {
            return QueryType.EXTRACTION;
        }

        // Ultimate fallback: existence
        return QueryType.EXISTENCE;
    }

    /**
     * Determine complexity level (1-4)
     */
    private static determineComplexity(queryLower: string, queryType: QueryType): number {
        let complexity = 1;

        // Base complexity by type
        switch (queryType) {
            case QueryType.EXISTENCE:
                complexity = 1;
                break;
            case QueryType.EXTRACTION:
                complexity = 2;
                break;
            case QueryType.SUMMARY:
                complexity = 2;
                break;
            case QueryType.COMPARISON:
                complexity = 3;
                break;
            case QueryType.ANALYSIS:
                complexity = 3;
                break;
        }

        // Increase complexity for multi-field extraction
        const fieldCount = (queryLower.match(/\b(and|,)\b/g) || []).length;
        if (queryType === QueryType.EXTRACTION && fieldCount >= 3) {
            complexity = Math.min(complexity + 1, 4);
        }

        // Increase for cross-document operations
        if (/\b(all|every|across|multiple)\b/.test(queryLower)) {
            complexity = Math.min(complexity + 1, 4);
        }

        // Increase for temporal/relationship queries
        if (/\b(over time|trend|since|until|before|after|relationship|connected)\b/.test(queryLower)) {
            complexity = Math.min(complexity + 1, 4);
        }

        // Decrease for simple yes/no
        if (/^\b(is|does|do|can|has|have)\b/.test(queryLower) && queryLower.length < 50) {
            complexity = Math.max(complexity - 1, 1);
        }

        return complexity;
    }

    /**
     * Determine legal context
     */
    private static determineLegalContext(queryLower: string): LegalContext {
        if (/\b(contract|agreement|terms|clause|provision)\b/.test(queryLower)) {
            return LegalContext.CONTRACT_REVIEW;
        }

        if (/\b(litigation|lawsuit|plaintiff|defendant|evidence)\b/.test(queryLower)) {
            return LegalContext.LITIGATION_SUPPORT;
        }

        if (/\b(compliance|regulation|standard|requirement|audit)\b/.test(queryLower)) {
            return LegalContext.COMPLIANCE;
        }

        if (/\b(due diligence|diligence|acquisition|merger)\b/.test(queryLower)) {
            return LegalContext.DUE_DILIGENCE;
        }

        return LegalContext.GENERAL;
    }

    /**
     * Determine expected output format
     */
    private static determineOutputFormat(queryLower: string, queryType: QueryType): OutputFormat {
        // Yes/No for simple existence
        if (queryType === QueryType.EXISTENCE && /^\b(is|does|do|can|has|have)\b/.test(queryLower)) {
            return OutputFormat.YES_NO_ANSWER;
        }

        // Table for multi-field extraction
        if (queryType === QueryType.EXTRACTION && /\b(and|,)\b.*\b(and|,)\b/.test(queryLower)) {
            return OutputFormat.TABLE;
        }

        // List for simple extraction
        if (queryType === QueryType.EXTRACTION && /\b(list|all)\b/.test(queryLower)) {
            return OutputFormat.LIST;
        }

        // Narrative for summary/analysis
        if (queryType === QueryType.SUMMARY || queryType === QueryType.ANALYSIS) {
            return OutputFormat.NARRATIVE;
        }

        // Structured data for everything else
        return OutputFormat.STRUCTURED_DATA;
    }

    /**
     * Calculate confidence in classification
     */
    private static calculateConfidence(queryLower: string, queryType: QueryType): number {
        let confidence = 0.5;

        // Strong indicators increase confidence
        switch (queryType) {
            case QueryType.EXISTENCE:
                if (/^\b(is there|does|do|exists?)\b/.test(queryLower)) confidence = 0.9;
                break;
            case QueryType.EXTRACTION:
                if (/\b(extract|find|list)\b.*\b(number|date|id)\b/.test(queryLower)) confidence = 0.85;
                break;
            case QueryType.COMPARISON:
                if (/\b(compare|versus|vs)\b/.test(queryLower)) confidence = 0.9;
                break;
            case QueryType.SUMMARY:
                if (/\b(summarize|summary)\b/.test(queryLower)) confidence = 0.9;
                break;
            case QueryType.ANALYSIS:
                if (/\b(analyze|trend|pattern)\b/.test(queryLower)) confidence = 0.85;
                break;
        }

        // Ambiguous queries decrease confidence
        if (queryLower.length < 20) confidence *= 0.8;
        if (!/\b(document|contract|invoice|po|agreement)\b/.test(queryLower)) confidence *= 0.9;

        return Math.min(confidence, 1.0);
    }

    /**
     * Generate reasoning for classification
     */
    private static generateReasoning(
        queryType: QueryType,
        complexity: number,
        legalContext: LegalContext
    ): string {
        const typeReason = {
            [QueryType.EXISTENCE]: 'Query asks about document existence',
            [QueryType.EXTRACTION]: 'Query requests specific data extraction',
            [QueryType.COMPARISON]: 'Query compares multiple entities',
            [QueryType.SUMMARY]: 'Query requests summarization',
            [QueryType.ANALYSIS]: 'Query requires analytical reasoning'
        }[queryType];

        const complexityReason = {
            1: 'Simple, straightforward query',
            2: 'Moderate complexity with multiple fields',
            3: 'Complex with cross-document or temporal reasoning',
            4: 'Highly complex requiring comprehensive analysis'
        }[complexity];

        return `${typeReason}. ${complexityReason}. Legal context: ${legalContext}.`;
    }
}
