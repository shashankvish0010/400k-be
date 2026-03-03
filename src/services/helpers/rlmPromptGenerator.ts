/**
 * RLM Prompt Generator Helper
 * 
 * Generates precise extraction prompts for sub-LLM calls in REPL-based RLM.
 * This module learns from the tool-based RLM's prompt engineering strategies
 * to improve extraction quality.
 */

import { QueryClassification, OutputFormat } from './rlmPersonaTypes';
import logger from '../../utils/logger';

export class RLMPromptGenerator {
    /**
     * Generate a precise extraction prompt for a sub-LLM call
     * 
     * This mimics the tool-based approach's focused extraction queries
     */
    static generateExtractionPrompt(
        userQuery: string,
        chunkText: string,
        classification: QueryClassification
    ): string {
        const fields = this.extractRequestedFields(userQuery);
        const entities = this.extractQueryEntities(userQuery);
        const intent = this.inferImplicitIntent(userQuery);

        logger.debug('🎯 Generating extraction prompt', {
            userQuery: userQuery.substring(0, 100),
            fieldsCount: fields.length,
            intent: intent.evidence_types
        });

        // Build focused extraction prompt
        let prompt = '';

        // 1. CLEAR TASK & AGENTIC REASONING
        prompt += `# TASK: AGENTIC INFORMATION EXTRACTION\n`;
        prompt += `Analyze the document below to find specific evidence for the user's query.\n\n`;

        prompt += `## INTENT REASONING:\n`;
        prompt += `User Query: "${userQuery}"\n`;
        prompt += `To answer this accurately, you must find any evidence of: ${intent.evidence_types.join(', ')}.\n`;
        prompt += `NOTE: This document might not BE the target document, but it might DISCUSS, REFERENCE, or AGGREGATE information about it. Both are valid findings.\n\n`;

        // 2. Requested fields
        if (fields.length > 0) {
            prompt += `## FIELDS TO EXTRACT:\n`;
            fields.forEach((field, idx) => {
                prompt += `${idx + 1}. ${field}\n`;
            });
            prompt += `\n`;
        }

        // 3. Entity filters (e.g., specific part numbers)
        if (entities.part_numbers.length > 0 || entities.companies.length > 0) {
            prompt += `## FILTER CRITERIA:\n`;
            if (entities.part_numbers.length > 0) prompt += `- Only extract data related to: ${entities.part_numbers.join(', ')}\n`;
            if (entities.companies.length > 0) prompt += `- Focus on entities: ${entities.companies.join(', ')}\n`;
            prompt += `\n`;
        }

        // 4. Document context (Wrapped in clear Markdown)
        prompt += `## DOCUMENT TEXT FOR ANALYSIS:\n`;
        prompt += `[--- START DOCUMENT ---]\n`;
        prompt += `${chunkText.substring(0, 5000)}\n`;
        prompt += `[--- END DOCUMENT ---]\n\n`;

        // 5. Output format instructions
        prompt += this.getOutputFormatInstructions(classification.expectedOutput, fields);

        // 6. Critical rules
        prompt += `\n## CRITICAL RULES:\n`;
        prompt += `- FIRST THINK: "The user asked for X. Does this document help? Why?" Write this in [Analysis].\n`;
        prompt += `- BEYOND LABELS: If the user asks for "Quotes", look for pricing emails, bid summaries, or mentions of quotes in letters.\n`;
        prompt += `- If a field is not present in the text, mark it as "Not Found"\n`;
        prompt += `- Extract exact values as they appear (preserve formatting)\n`;
        prompt += `- Cite specific text snippets as evidence\n`;

        return prompt;
    }

    /**
     * Infer implicit intent from query
     */
    private static inferImplicitIntent(query: string): { evidence_types: string[] } {
        const lower = query.toLowerCase();
        const evidence: string[] = [];

        if (lower.includes('purchase order') || lower.includes(' po ')) {
            evidence.push('Actual Purchase Orders', 'PO numbers in emails', 'Requests for POs', 'PO fulfillment updates');
        }
        if (lower.includes('quote') || lower.includes('pricing') || lower.includes('quotation')) {
            evidence.push('Formal Quotes', 'Pricing emails', 'Price bid references', 'Quote conversion requests');
        }
        if (lower.includes('invoice')) {
            evidence.push('Invoice documents', 'Payment records', 'Invoice numbers in correspondence');
        }

        if (evidence.length === 0) {
            evidence.push('Direct mentions of the subject', 'Related transactional data');
        }

        return { evidence_types: evidence };
    }

    /**
     * Extract requested fields from user query
     */
    private static extractRequestedFields(query: string): string[] {
        const fields: string[] = [];
        const lowerQuery = query.toLowerCase();

        // Invoice-related
        if (/invoice\s*(number|num|no|#)?/i.test(query)) {
            fields.push('Invoice Number');
        }

        // Purchase Order
        if (/purchase\s*order|po\s*(number|num|no|#)?/i.test(query)) {
            fields.push('Purchase Order Number');
        }

        // Quantity
        if (/quantit(y|ies)|qty|amount|shipped/i.test(query)) {
            fields.push('Quantity Shipped');
        }

        // Price/Cost
        if (/price|cost|unit\s*price/i.test(query)) {
            fields.push('Unit Price');
        }

        // Manufacturer
        if (/manufacturer|vendor|supplier|made\s*by/i.test(query)) {
            fields.push('Manufacturer');
        }

        // Date
        if (/date|when|time/i.test(query)) {
            fields.push('Date');
        }

        // Description
        if (/description|details|spec/i.test(query)) {
            fields.push('Description');
        }

        // Part Number
        if (/part\s*(number|num|no|#)/i.test(query)) {
            fields.push('Part Number');
        }

        // Shipping/Delivery
        if (/ship(ment|ping)|deliver(y|ed)/i.test(query)) {
            fields.push('Shipping Information');
        }

        // Contract
        if (/contract/i.test(query)) {
            fields.push('Contract Number');
        }

        // Fallback - if no specific fields identified, extract "all mentioned details"
        if (fields.length === 0) {
            fields.push('All mentioned details relevant to the query');
        }

        return fields;
    }

    /**
     * Extract entities from query (part numbers, companies, etc.)
     */
    private static extractQueryEntities(query: string): {
        part_numbers: string[];
        companies: string[];
        identifiers: string[];
    } {
        const entities = {
            part_numbers: [] as string[],
            companies: [] as string[],
            identifiers: [] as string[]
        };

        // Part numbers (e.g., D38999/24WC35PN)
        const partNumberPattern = /[A-Z]\d{5}\/\d{2}[A-Z]{2}\d{2}[A-Z]{2}/g;
        const partMatches = query.match(partNumberPattern);
        if (partMatches) {
            entities.part_numbers.push(...partMatches);
        }

        // Invoice numbers (e.g., INV-12345)
        const invoicePattern = /INV-?\d+/gi;
        const invMatches = query.match(invoicePattern);
        if (invMatches) {
            entities.identifiers.push(...invMatches);
        }

        // PO numbers (e.g., PO-12345)
        const poPattern = /PO-?\d+/gi;
        const poMatches = query.match(poPattern);
        if (poMatches) {
            entities.identifiers.push(...poMatches);
        }

        return entities;
    }

    /**
     * Get output format instructions based on expected format
     */
    private static getOutputFormatInstructions(
        format: OutputFormat,
        fields: string[]
    ): string {
        switch (format) {
            case OutputFormat.STRUCTURED_DATA:
            case OutputFormat.TABLE:
                return `OUTPUT FORMAT (JSON):
{
${fields.map(f => `  "${this.fieldToKey(f)}": "extracted value or 'Not Found'"`).join(',\n')}
}`;

            case OutputFormat.LIST:
                return `OUTPUT FORMAT (Bulleted List):
${fields.map(f => `- ${f}: [extracted value or 'Not Found']`).join('\n')}`;

            case OutputFormat.YES_NO_ANSWER:
                return `OUTPUT FORMAT:
Answer "Yes" or "No" followed by supporting evidence if "Yes".`;

            case OutputFormat.NARRATIVE:
                return `OUTPUT FORMAT:
Provide a clear, narrative response including all extracted information.`;

            default:
                return `OUTPUT FORMAT:
Provide extracted data in a clear, structured format.`;
        }
    }

    /**
     * Convert field name to JSON key
     */
    private static fieldToKey(field: string): string {
        return field
            .toLowerCase()
            .replace(/\s+/g, '_')
            .replace(/[^a-z0-9_]/g, '');
    }

    /**
     * Generate a Python helper function that can be injected into prompts
     * 
     * This allows the generated Python code to call precise extraction prompts
     */
    static generatePythonHelperCode(userQuery: string, classification: QueryClassification): string {
        const fields = this.extractRequestedFields(userQuery);
        const entities = this.extractQueryEntities(userQuery);

        return `
def generate_extraction_prompt(chunk_text: str) -> str:
    """
    Generate a precise extraction prompt for this specific query.
    This helper ensures sub-LLM calls have focused, actionable instructions.
    """
    
    # Fields to extract (derived from user query)
    fields = ${JSON.stringify(fields)}
    
    # Entity filters
    part_numbers = ${JSON.stringify(entities.part_numbers)}
    
    # Build extraction prompt
    prompt = "EXTRACTION TASK:\\n"
    prompt += "Extract the following information from the document text below.\\n\\n"
    
    # Add fields
    if fields:
        prompt += "FIELDS TO EXTRACT:\\n"
        for i, field in enumerate(fields, 1):
            prompt += f"{i}. {field}\\n"
        prompt += "\\n"
    
    # Add filters
    if part_numbers:
        prompt += "FILTER CRITERIA:\\n"
        prompt += f"Only extract data related to: {', '.join(part_numbers)}\\n\\n"
    
    # Add document text
    prompt += "DOCUMENT TEXT:\\n"
    prompt += chunk_text[:2000] + "\\n\\n"
    
    # Add output format
    prompt += "OUTPUT FORMAT (JSON):\\n{\\n"
    for field in fields:
        key = field.lower().replace(' ', '_').replace('#', '').replace('/', '')
        prompt += f'  "{key}": "extracted value or \\'Not Found\\'",\\n'
    prompt += "}\\n\\n"
    
    # Add critical rules
    prompt += "CRITICAL RULES:\\n"
    prompt += "- If a field is not present, mark it as 'Not Found'\\n"
    prompt += "- Extract exact values as they appear\\n"
    prompt += "- Be precise and cite text snippets\\n"
    
    return prompt
`;
    }
}
