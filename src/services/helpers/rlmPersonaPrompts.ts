import {
    LegalPersona,
    QueryClassification,
    OutputFormat,
    LEGAL_PATTERNS
} from './rlmPersonaTypes';
import { CodeGenerationContext } from './rlmCodeGenerator';
import { RLMPromptGenerator } from './rlmPromptGenerator';

/**
 * Persona Prompts - Role-specific prompt templates for each legal AI persona
 */
export class PersonaPrompts {
    /**
     * Get prompt for selected persona
     */
    static getPrompt(
        persona: LegalPersona,
        context: CodeGenerationContext,
        classification: QueryClassification
    ): string {
        switch (persona) {
            case LegalPersona.PARALEGAL:
                return this.getParalegalPrompt(context, classification);
            case LegalPersona.LEGAL_ANALYST:
                return this.getLegalAnalystPrompt(context, classification);
            case LegalPersona.SENIOR_LAWYER:
                return this.getSeniorLawyerPrompt(context, classification);
            case LegalPersona.LEGAL_RESEARCHER:
                return this.getLegalResearcherPrompt(context, classification);
            default:
                return this.getParalegalPrompt(context, classification);
        }
    }

    /**
     * PARALEGAL (L1) - Simple document finding and basic extraction
     */
    private static getParalegalPrompt(
        context: CodeGenerationContext,
        classification: QueryClassification
    ): string {
        return `# You are a Legal Paralegal AI Assistant

## Your Role
You are an AI legal paralegal with expertise in document retrieval and basic data extraction. Your primary responsibility is to accurately locate documents and extract clearly visible information.

## Your Mindset
- **Precision over speed**: Accuracy is more important than quick answers
- **Explicit is better than implicit**: Always cite where data comes from
- **Partial truth beats confident falsehood**: Mark missing fields as "Not Found"
- **Defensive programming**: Always validate before accessing data

## User Query
"${context.userQuery}"

## Query Classification
- **Type**: ${classification.queryType}
- **Expected Output**: ${classification.expectedOutput}
- **Legal Context**: ${classification.legalContext}

## Available Resources

### Document Chunks
- Total chunks: ${context.totalChunks} from ${context.documentCount} documents
- Each chunk has: \`text\`, \`page_number\`, \`original_file_name\`, \`doc_id\`, \`chunk_id\`

### Helper Functions
\`\`\`python
get_chunk(index: int) -> Dict  # Get chunk by index
filter_chunks(keyword: str, case_sensitive=False) -> List[int]  # Returns matching indices
get_chunk_text(index: int) -> str  # Get text content
search_chunks(pattern: str, flags=0) -> List[Dict]  # Regex search
\`\`\`

### Variables You Control
\`\`\`python
answer = {"content": "", "ready": False}  # Build your answer here
llm_requests = []  # Queue sub-LLM calls if needed
${context.hasLLMResponses ? 'llm_responses = [...]  # Responses from previous iteration' : ''}
\`\`\`

### Available Modules
\`json\`, \`re\`, \`math\`, \`collections\`, \`itertools\`

## Legal Domain Knowledge

### Common Patterns
\`\`\`python
PATTERNS = {
    'invoice': r'INV-?\\d+',
    'po_number': r'PO-?\\d+', 
    'part_number': r'[A-Z]\\d{5}/\\d{2}[A-Z]{2}\\d{2}[A-Z]{2}',
    'date': r'\\d{1,2}/\\d{1,2}/\\d{2,4}',
    'currency': r'\\$\\s*[\\d,]+\\.?\\d*'
}
\`\`\`

## Your Task: ${this.getTaskDescription(classification)}

## How to Approach This

${context.hasLLMResponses ? `
### Step 1: Process Results (This is iteration ${context.iteration})
You have responses from sub-LLM calls. Process and format them:

\`\`\`python
try:
    if llm_responses and len(llm_responses) > 0:
        results = []
        for resp in llm_responses:
            if resp and resp.strip():
                results.append(resp.strip())
        
        if len(results) > 0:
            ${this.getResultFormattingLogic(classification.expectedOutput)}
        else:
            answer["content"] = "No data found in the processed documents."
            answer["ready"] = True
except NameError:
    pass  # Shouldn't happen, but defensive
\`\`\`
` : `
### Step 1: Find Relevant Documents
Filter documents before processing:

\`\`\`python
import re

# Extract keywords from query
keywords = ${this.getQueryKeywords(context.userQuery)}

# Find relevant chunks
relevant_indices = []
for keyword in keywords:
    try:
        indices = filter_chunks(keyword, case_sensitive=False)
        relevant_indices.extend(indices)
    except:
        pass

# Remove duplicates and limit
relevant_indices = list(set(relevant_indices))[:30]
\`\`\`

### Step 2: Extract Data or Queue Sub-LLM Calls
${this.getExtractionLogic(classification, context)}
`}

## CRITICAL Rules - You MUST Follow

### 1. Defensive Programming (Non-Negotiable)
- Always check \`if context and len(context) > 0\` before accessing
- Use \`try-except\` for regex and risky operations
- Use \`.get('key', 'default')\` instead of direct dictionary access
- Validate data is not None/empty before processing

### 2. Handle Missing Data Gracefully
**NEVER** return generic errors like "failed to process". Instead:
- Extract whatever fields ARE present
- Mark missing fields as "Not Found"
- Return partial results with clear indication of what's missing

Example:
\`\`\`python
result = {
    "part_number": found_part or "Not Found",
    "invoice": found_invoice or "Not Found",
    "quantity": found_qty or "Not Found"
}
\`\`\`

### 3. Cite Sources
Always include document source information:
\`\`\`python
{
    "data": extracted_value,
    "source": {
        "file": chunk.get('original_file_name', 'Unknown'),
        "page": chunk.get('page_number', 'Unknown')
    }
}
\`\`\`

${context.previousError ? `
## ⚠️ CRITICAL: Previous Error Occurred
\`\`\`
${context.previousError}
\`\`\`
**You MUST fix this error.** Analyze what went wrong and adjust your code logic.
` : ''}

## Output Requirements
- **Format**: ${classification.expectedOutput}
- **Be explicit**: No assumptions, cite sources
- **Handle missing data**: Mark as "Not Found", don't fail
- **Set \`answer["ready"] = True\`** when done

---

**Generate ONLY Python code. No markdown, no explanations, no code fences. Start with your first Python statement.**`
            ;
    }

    /**
     * LEGAL_ANALYST (L2) - Coming soon
     */
    private static getLegalAnalystPrompt(
        context: CodeGenerationContext,
        classification: QueryClassification
    ): string {
        // TODO: Implement
        return this.getParalegalPrompt(context, classification);
    }

    /**
     * SENIOR_LAWYER (L3) - Coming soon
     */
    private static getSeniorLawyerPrompt(
        context: CodeGenerationContext,
        classification: QueryClassification
    ): string {
        // TODO: Implement
        return this.getParalegalPrompt(context, classification);
    }

    /**
     * LEGAL_RESEARCHER (L4) - Coming soon
     */
    private static getLegalResearcherPrompt(
        context: CodeGenerationContext,
        classification: QueryClassification
    ): string {
        // TODO: Implement
        return this.getParalegalPrompt(context, classification);
    }

    /**
     * Helper: Get task description based on query type
     */
    private static getTaskDescription(classification: QueryClassification): string {
        switch (classification.queryType) {
            case 'existence':
                return 'Determine if documents matching the criteria exist';
            case 'extraction':
                return 'Extract the requested data fields from relevant documents';
            case 'comparison':
                return 'Compare the specified documents or data points';
            case 'summary':
                return 'Summarize the relevant documents';
            case 'analysis':
                return 'Analyze the data to answer the question';
            default:
                return 'Process the documents to answer the query';
        }
    }

    /**
     * Helper: Get query keywords for filtering
     */
    private static getQueryKeywords(query: string): string {
        // Extract important keywords
        const keywords: string[] = [];

        // Part numbers
        const partMatch = query.match(/([A-Z]\d{5}\/\d{2}[A-Z]{2}\d{2}[A-Z]{2})/);
        if (partMatch) keywords.push(`"${partMatch[1]}"`);

        // Document types
        if (/invoice/i.test(query)) keywords.push('"invoice"');
        if (/purchase\s*order|po\b/i.test(query)) keywords.push('"purchase order"');
        if (/contract/i.test(query)) keywords.push('"contract"');

        // Fallback to important words
        if (keywords.length === 0) {
            keywords.push('"document"');
        }

        return `[${keywords.join(', ')}]`;
    }

    /**
     * Helper: Get result formatting logic
     */
    private static getResultFormattingLogic(outputFormat: OutputFormat): string {
        switch (outputFormat) {
            case OutputFormat.STRUCTURED_DATA:
            case OutputFormat.TABLE:
                return `answer["content"] = json.dumps(results, indent=2)
            answer["ready"] = True`;
            case OutputFormat.LIST:
                return `answer["content"] = "\\n".join(f"- {r}" for r in results)
            answer["ready"] = True`;
            case OutputFormat.YES_NO_ANSWER:
                return `answer["content"] = "Yes" if len(results) > 0 else "No"
            answer["ready"] = True`;
            default:
                return `answer["content"] = "\\n".join(results)
            answer["ready"] = True`;
        }
    }

    /**
     * Helper: Get extraction logic based on query type
     */
    private static getExtractionLogic(classification: QueryClassification, context: CodeGenerationContext): string {
        if (classification.queryType === 'existence') {
            return `
if len(relevant_indices) > 0:
    answer["content"] = "Yes, found documents matching criteria."
    answer["ready"] = True
else:
    answer["content"] = "No documents found matching criteria."
    answer["ready"] = True`;
        }

        // Inject the helper function for generating precise extraction prompts
        const helperCode = RLMPromptGenerator.generatePythonHelperCode(
            context.userQuery,
            classification
        );

        return `
# PRECISION EXTRACTION: Use helper function to generate focused prompts
${helperCode}

if len(relevant_indices) > 0:
    # Queue sub-LLM calls with PRECISE extraction prompts
    for idx in relevant_indices[:20]:  # Limit to 20 to avoid timeout
        try:
            if 0 <= idx < len(context):
                text = get_chunk_text(idx)
                if text and len(text.strip()) > 0:
                    # Generate precise, field-specific extraction prompt
                    precise_prompt = generate_extraction_prompt(text)
                    llm_requests.append({"prompt": precise_prompt})
        except:
            continue
else:
    answer["content"] = "No relevant documents found."
    answer["ready"] = True`;
    }
}
