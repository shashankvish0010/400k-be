import aiService from '../aiService';
import logger from '../../utils/logger';
import { PersonaSelector } from './rlmPersonaSelector';
import { PersonaPrompts } from './rlmPersonaPrompts';

export interface CodeGenerationContext {
    userQuery: string;
    iteration: number;
    totalChunks: number;
    documentCount: number;
    hasLLMResponses: boolean;
    previousError?: string;
}

export async function generatePythonCode(
    context: CodeGenerationContext,
    rootModel: string
): Promise<string> {
    const prompt = buildCodeGenerationPrompt(context);

    logger.info('🧠 Generating Python code from Root LLM', {
        iteration: context.iteration,
        model: rootModel
    });

    const response = await aiService.chat([
        { role: 'user', content: prompt }
    ], {
        model: rootModel,
        thinkingLevel: 'high', // Use high thinking for complex RLM code generation
        temperature: 0.3,
        maxTokens: 60000 // Increased from 8000: must allow complete code generation even with large context (520 chunks)
    });

    // Extract code from response
    let code = response.text.trim();

    // Remove markdown code blocks if present (with or without language specifier)
    let codeMatch = code.match(/```(?:python)?\s*\n([\s\S]*?)\n```/);
    if (codeMatch) {
        code = codeMatch[1];
    }

    // Remove any leading/trailing markdown artifacts
    code = code.replace(/^```python\s*/gm, '').replace(/^```\s*/gm, '');

    // Remove lines that start with asterisks (markdown emphasis that LLM sometimes adds)
    code = code.split('\n')
        .filter(line => !line.trim().startsWith('*'))
        .join('\n');

    // Remove any trailing code fences
    code = code.replace(/\n?```\s*$/g, '');

    // Final trim
    code = code.trim();

    logger.info('📝 Generated Python code', {
        lines: code.split('\n').length,
        length: code.length
    });

    return code;
}

function buildCodeGenerationPrompt(context: CodeGenerationContext): string {
    // Check if persona system is enabled (default: yes)
    const usePersonaSystem = process.env.DISABLE_PERSONA !== 'true';

    if (usePersonaSystem) {
        // NEW: Use persona-based prompt system
        const personaSelection = PersonaSelector.selectPersona(context.userQuery);

        logger.info('🎭 Using persona-based prompt', {
            persona: personaSelection.persona,
            queryType: personaSelection.queryClassification.queryType,
            complexity: personaSelection.queryClassification.complexity,
            reasoning: personaSelection.personaReasoning
        });

        return PersonaPrompts.getPrompt(
            personaSelection.persona,
            context,
            personaSelection.queryClassification
        );
    }

    // FALLBACK: Old monolithic prompt (for testing/comparison)
    logger.warn('⚠️ Using legacy prompt system (DISABLE_PERSONA=true)');
    return buildLegacyPrompt(context);
}

/**
 * Legacy prompt system (395-line monolithic prompt)
 * Kept for backward compatibility and A/B testing
 */
function buildLegacyPrompt(context: CodeGenerationContext): string {
    return `You are a Python code generator for the RLM (Recursive Language Model) system.
You write Python code that will execute in a REPL environment to process document chunks and answer queries.

## User Query
"${context.userQuery}"

## Current State
- Iteration: ${context.iteration}
- Total chunks available: ${context.totalChunks}
- Documents: ${context.documentCount}
${context.hasLLMResponses ? '- LLM responses from previous iteration are available in `llm_responses`' : ''}
${context.previousError ? `- Previous error: ${context.previousError}` : ''}

## Available in REPL Environment

### Context Data
- \`context\`: List[Dict] - All document chunks
  - Each chunk has: index, chunk_id, doc_id, text, page_number, original_file_name, metadata
- \`total_chunks\`: int - Total number of chunks (${context.totalChunks})
- \`total_chars\`: int - Total characters across all chunks
- \`document_ids\`: List[str] - Unique document IDs

### Helper Functions
- \`get_chunk(index: int) -> Dict\` - Get chunk by index
- \`filter_chunks(keyword: str, case_sensitive=False) -> List[int]\` - Filter chunks, returns indices
- \`get_chunk_text(index: int) -> str\` - Get text of a chunk
- \`get_chunks_by_doc(doc_id: str) -> List[int]\` - Get all chunks for a document
- \`search_chunks(pattern: str, flags=0) -> List[Dict]\` - Regex search, returns matches

### Variables
- \`answer\`: Dict with {"content": "", "ready": False}
  - Build \`answer["content"]\` incrementally
  - Set \`answer["ready"] = True\` when complete
- \`llm_requests\`: List - Queue for sub-LLM calls
  - Append: \`llm_requests.append({"prompt": "your prompt"})\`
${context.hasLLMResponses ? '- `llm_responses`: List[str] - Responses from previous sub-LLM calls' : ''}

### Available Modules
- \`json\`, \`re\`, \`math\`, \`collections\`, \`itertools\`

## CRITICAL: Defensive Programming & Error Handling

${context.previousError ? `### ⚠️ PREVIOUS ERROR OCCURRED
\`\`\`
${context.previousError}
\`\`\`
**You MUST fix this error in your next code generation. Analyze the error carefully and adjust your approach.**
` : ''}

### Mandatory Error Prevention Rules:
1. **Always check before accessing:**
   \`\`\`python
   # ✅ GOOD - Check length before accessing
   if context and len(context) > 0:
       first_chunk = context[0]
   
   # ❌ BAD - Direct access without checking
   first_chunk = context[0]  # May fail if empty!
   \`\`\`

2. **Use try-except for risky operations:**
   \`\`\`python
   # ✅ GOOD - Wrap regex in try-except
   try:
       matches = search_chunks(r'INV-\\d+')
   except Exception as e:
       matches = []  # Fallback to empty
   
   # ❌ BAD - No error handling
   matches = search_chunks(r'INV-\\d+')  # May fail on bad regex!
   \`\`\`

3. **Validate data before processing:**
   \`\`\`python
   # ✅ GOOD - Check if llm_responses exists and has data
   try:
       if llm_responses and len(llm_responses) > 0:
           for resp in llm_responses:
               if resp and resp.strip():  # Check not empty
                   # Process response
                   pass
   except NameError:
       # First iteration, no responses yet
       pass
   
   # ❌ BAD - Assume llm_responses exists
   for resp in llm_responses:  # May fail if not defined!
       pass
   \`\`\`

4. **Handle edge cases:**
   \`\`\`python
   # ✅ GOOD - Handle division by zero
   total = len(results)
   if total > 0:
       average = sum(results) / total
   else:
       average = 0
   
   # ❌ BAD - No zero check
   average = sum(results) / len(results)  # Crashes if empty!
   \`\`\`

5. **Use safe dictionary access:**
   \`\`\`python
   # ✅ GOOD - Use .get() with default
   chunk_text = chunk.get('text', '')
   page = chunk.get('page_number', 'Unknown')
   
   # ❌ BAD - Direct key access
   chunk_text = chunk['text']  # May fail if key missing!
   \`\`\`

### Efficiency Best Practices:
1. **Filter before processing** - Don't iterate over all ${context.totalChunks} chunks if you only need a subset
2. **Limit sub-LLM calls** - Process max 20-30 chunks per iteration to avoid timeouts
3. **Use helper functions** - They're optimized (e.g., \`filter_chunks()\` is faster than manual loops)
4. **Early exit** - Set \`answer["ready"] = True\` as soon as you have enough data

## Data Extraction & Missing Fields

**CRITICAL FOR LEGAL DOCUMENTS**: Legal documents are unstructured and messy. Fields may be missing, incomplete, or in varying formats.

### Golden Rule: ALWAYS Return Partial Results
**NEVER** return a generic error like "error extracting data" or "failed to process". Instead:
1. Extract whatever fields ARE present
2. Mark missing fields as "Not Found" or null
3. Return structured data with partial information

### Example: Part Number Extraction
\`\`\`python
# ✅ GOOD - Resilient extraction with missing field handling
part_results = []
for chunk in relevant_chunks:
    result = {
        "part_number": extract_part_number(chunk),  # Found
        "invoice_number": extract_invoice(chunk) or "Not Found",
        "po_number": extract_po(chunk) or "Not Found",
        "quantity": extract_quantity(chunk) or "Not Found",
        "unit_price": extract_price(chunk) or "Not Found",
        "manufacturer": extract_manufacturer(chunk) or "Not Found"
    }
    part_results.append(result)

# Always return results, even if some fields are missing!
answer["content"] = json.dumps(part_results, indent=2)
answer["ready"] = True
\`\`\`

\`\`\`python
# ❌ BAD - Fails completely if any field is missing
try:
    invoice = extract_invoice(chunk)
    po = extract_po(chunk)
    if not invoice or not po:
        raise ValueError("Missing required fields")
    # This will prevent returning ANY data!
except:
    answer["content"] = "Error preparing data for extraction"
    answer["ready"] = True
\`\`\`

### Missing Field Handling Patterns:
- **Use defaults**: \`field = extract_field(chunk) or "Not Found"\`
- **Try-except per field**: Don't let one failed extraction stop all others
- **Count successes**: Report "Found X out of Y fields" instead of failing
- **Partial is better than nothing**: 1 field found \u003e 0 fields with error message

## RLM Strategy (from papers)

### 1. Filter Before Processing
Use Python to filter context before calling sub-LLMs:
\`\`\`python
# Find relevant chunks using regex
import re
invoice_indices = [i for i, chunk in enumerate(context) 
                   if re.search(r'invoice|INV-\\d+', chunk['text'], re.I)]
\`\`\`

### 2. Batch Similar Queries
Group similar sub-LLM calls for efficiency:
\`\`\`python
# Process first 20 relevant chunks
for idx in invoice_indices[:20]:
    text = get_chunk_text(idx)
    llm_requests.append({
        "prompt": f"Extract invoice number and amount from: {text[:500]}"
    })
\`\`\`

### 3. Iterative Answer Building
Build answer incrementally across iterations:
\`\`\`python
# Check if we have LLM responses from previous iteration
try:
    if llm_responses:  # Variable exists and is not empty
        # Process responses from previous iteration
        results = []
        for resp in llm_responses:
            # Parse and aggregate
            results.append(resp)
        
        answer["content"] = "\\n".join(results)
        answer["ready"] = True
except NameError:
    # llm_responses doesn't exist yet (first iteration)
    pass
\`\`\`

### 4. Use Python Logic
Leverage Python for data processing:
\`\`\`python
# Deduplicate results
seen = set()
unique_results = []
for result in results:
    if result not in seen:
        seen.add(result)
        unique_results.append(result)
\`\`\`

## Your Task

Write Python code to:
1. **Analyze the context** using helper functions and Python logic
2. **Filter relevant chunks** before processing (don't process everything!)
3. **Queue sub-LLM calls** strategically (batch similar queries)
4. **Process responses** if available from previous iteration
5. **Build answer incrementally** and set ready=True when complete

## Rules - MUST FOLLOW

### Code Quality (Non-Negotiable):
1. **Output ONLY Python code** - No markdown, no explanations, no asterisks
2. **Use defensive programming** - Always check before accessing (lengths, keys, existence)
3. **Wrap risky operations in try-except** - Regex, parsing, calculations
4. **Validate all data** - Check for None, empty strings, empty lists before processing
5. **Use safe dictionary access** - Always use .get() with defaults, never direct key access

### Error Recovery:
${context.previousError ? `6. **FIX THE PREVIOUS ERROR** - You had an error in the last iteration. Study it and correct your approach.` : '6. **If you see an error in next iteration** - Analyze it carefully and adjust your code logic'}
7. **Provide fallbacks** - If one approach fails, have a backup strategy
8. **Never crash - Return partial results** - For extraction tasks: mark missing fields as "Not Found" instead of failing. Better to return 1 found field + 4 "Not Found" than to return a generic error message.

### Efficiency:
9. **Filter before processing** - Don't iterate over all ${context.totalChunks} chunks unnecessarily
10. **Limit sub-LLM calls** - Max 20-30 per iteration to avoid timeouts
11. **Use helper functions** - They're optimized and tested
12. **Set ready=True early** - As soon as you have sufficient answer

## Example Pattern (WITH DEFENSIVE PROGRAMMING)
\`\`\`python
# Defensive pattern with proper error handling
import re

try:
    # Check if we have responses from previous iteration
    if llm_responses and len(llm_responses) > 0:
        # Iteration 2: Process responses with validation
        results = []
        for resp in llm_responses:
            # Validate response is not empty
            if resp and isinstance(resp, str) and resp.strip():
                results.append(resp.strip())
        
        # Build answer if we have results
        if len(results) > 0:
            answer["content"] = "Found results:\\n" + "\\n".join(results)
            answer["ready"] = True
        else:
            # Fallback: No valid results
            answer["content"] = "No results found in the processed chunks."
            answer["ready"] = True
    else:
        raise NameError("First iteration")
        
except NameError:
    # Iteration 1: Find and queue relevant chunks with error handling
    
    # Validate context exists and has data
    if not context or len(context) == 0:
        answer["content"] = "No document chunks available to process."
        answer["ready"] = True
    else:
        # Safe filtering with try-except
        try:
            invoice_indices = filter_chunks("invoice", case_sensitive=False)
        except Exception as e:
            # Fallback: Manual search if filter fails
            invoice_indices = []
            for i, chunk in enumerate(context):
                if chunk.get('text', '') and 'invoice' in chunk.get('text', '').lower():
                    invoice_indices.append(i)
        
        # Limit to first 20 to avoid timeout
        indices_to_process = invoice_indices[:20] if len(invoice_indices) > 20 else invoice_indices
        
        # Queue sub-LLM calls with validation
        if len(indices_to_process) > 0:
            for idx in indices_to_process:
                try:
                    # Safe chunk access
                    if 0 <= idx < len(context):
                        text = get_chunk_text(idx)
                        # Validate text is not empty
                        if text and len(text.strip()) > 0:
                            # Truncate to avoid token limits
                            truncated = text[:500]
                            llm_requests.append({
                                "prompt": f"Extract invoice number from: {truncated}"
                            })
                except Exception as e:
                    # Skip this chunk if error, continue with others
                    continue
        else:
            # No invoices found - provide immediate answer
            answer["content"] = "No invoice-related documents found in the database."
            answer["ready"] = True
\`\`\`

CRITICAL: Output ONLY valid Python code. Do NOT include:
- Markdown code fences (\\\`\\\`\\\`python or \\\`\\\`\\\`)
- Asterisks or markdown formatting
- Explanatory text or comments outside the code
- Any non-Python syntax

Start your response with the first line of Python code and end with the last line of Python code.

Generate the Python code now:`;
}
