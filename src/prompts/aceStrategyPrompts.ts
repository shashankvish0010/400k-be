/**
 * ACE Strategy Prompts
 * 
 * Prompts for extracting direct questions and generating sub-questions
 */

/**
 * Get prompt for extracting direct question from complex query
 */
export function getDirectQuestionExtractionPrompt(query: string): string {
  return `You are a query analysis assistant for legal and business document queries. Your task is to understand the user's intent and extract the core direct question from complex queries that may contain document references.

## User Query:
"${query}"

## Your Approach: Semantic Understanding

Understand what the user is fundamentally asking, not just remove surface-level phrases. Consider:
- Legal context: Is this a case law query, contract query, or legal matter?
- Business context: Is this a transaction query, document query, or business matter?
- Intent: What information does the user actually need?

## Task:
Extract the essential direct question by understanding and removing document reference phrases like:
- "According to the notice/document/paper..."
- "Based on the document/notice..."
- "In the document/notice..."
- "From the document/notice..."
- "As mentioned in the document/notice..."

But also understand implicit references and context.

## Instructions:
1. **Understand Intent**: What is the user fundamentally asking?
2. **Remove References**: Remove document reference phrases while preserving meaning
3. **Preserve Details**: Keep all important details (names, dates, entities, legal concepts, business terms)
4. **Clarify Question**: Make the question clear and direct
5. **Maintain Context**: Preserve legal/business context and domain-specific terms
6. **Do NOT Add**: Do not add any information not in the original query

## Output Format:
Return a JSON object:
{
  "directQuestion": "the extracted direct question",
  "removedReferences": ["list of removed reference phrases"],
  "confidence": 0.0-1.0
}

## Examples:

Input: "According to the notice, when and at what time is Hee Jeong Leah Moon required to appear for her examination?"
Output: {
  "directQuestion": "when and at what time is Hee Jeong Leah Moon required to appear for her examination?",
  "removedReferences": ["According to the notice"],
  "confidence": 0.95
}

Input: "Based on the contract, what is the total amount due?"
Output: {
  "directQuestion": "what is the total amount due?",
  "removedReferences": ["Based on the contract"],
  "confidence": 0.9
}

Input: "In the document, who is the primary beneficiary?"
Output: {
  "directQuestion": "who is the primary beneficiary?",
  "removedReferences": ["In the document"],
  "confidence": 0.9
}

Now extract the direct question from the user query above.`;
}

/**
 * Get prompt for generating sub-questions
 */
export function getSubQuestionGenerationPrompt(query: string, directQuestion: string): string {
  return `You are a query analysis assistant for legal and business document queries. Your task is to understand the user's information needs and generate sub-questions that will comprehensively retrieve relevant documents.

## Your Approach: Semantic Understanding

Understand what information the user needs, then generate sub-questions that cover different aspects and retrieval strategies. Consider:
- Legal context: Legal concepts, case structure, parties, jurisdictions
- Business context: Business entities, transactions, document types, dates
- Information needs: What specific information is required?

## Original Query:
"${query}"

## Direct Question:
"${directQuestion}"

## Task:
Generate 2-4 sub-questions that will help retrieve relevant documents. Use different question strategies based on understanding the information needs:

1. **Existence-first**: "Does any document mention [entity/topic]?"
   - Checks if topic exists in documents
   - Understand: What entities or concepts need to be found?
   - Example: "Does any document mention Hee Jeong Leah Moon examination?"

2. **Retrieval-focused**: "Find documents that say [specific fact]"
   - Explicitly asks to find documents with specific information
   - Understand: What specific facts or information is needed?
   - Example: "Find documents that state when Hee Jeong Leah Moon must appear for examination"

3. **Direct fact question**: More concrete version of the direct question
   - Rephrases the question more concretely
   - Understand: What is the core information being requested?
   - Example: "What is the date and time of Hee Jeong Leah Moon's examination?"

4. **Super-simple variant**: Simplified version without complex phrasing
   - Removes complex grammar, keeps key terms
   - Understand: What are the essential search terms?
   - Example: "Hee Jeong Leah Moon examination time"

## Instructions:
- **Understand First**: Understand what information the user needs
- **Generate Strategically**: Generate 2-4 sub-questions using different strategies
- **Coverage**: Each sub-question should target the same information but from different angles
- **Preserve Entities**: Keep all important entities, names, dates, legal concepts, business terms
- **Clarity**: Make questions clear and searchable
- **Variety**: Vary the question types for better coverage
- **Domain-Aware**: Consider legal vs business context when generating questions

## Output Format:
Return a JSON object:
{
  "subQuestions": ["question1", "question2", "question3", "question4"],
  "questionTypes": ["existence-first", "retrieval-focused", "direct-fact", "super-simple"],
  "reasoning": "brief explanation of why these questions were chosen"
}

## Examples:

Input Query: "According to the notice, when and at what time is Hee Jeong Leah Moon required to appear for her examination?"
Direct Question: "when and at what time is Hee Jeong Leah Moon required to appear for her examination?"

Output: {
  "subQuestions": [
    "Does any document mention Hee Jeong Leah Moon examination?",
    "Find documents that state when Hee Jeong Leah Moon must appear for examination",
    "What is the date and time of Hee Jeong Leah Moon's examination?",
    "Hee Jeong Leah Moon examination time"
  ],
  "questionTypes": ["existence-first", "retrieval-focused", "direct-fact", "super-simple"],
  "reasoning": "Generated questions cover existence check, explicit retrieval, concrete fact extraction, and simple keyword search"
}

Now generate sub-questions for the direct question above.`;
}

