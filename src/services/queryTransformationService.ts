/**
 * Query Transformation Service
 * 
 * Transforms messy natural language queries with conversation context
 * into structured QuerySpec objects for reliable search/RAG execution.
 * 
 * Pipeline: interpret_intent → extract_entities → normalize → validate/fallback
 * 
 * Uses GPT-5 for intent classification and entity extraction
 */

import {
  QuerySpec,
  QueryIntent,
  ConversationContext,
  QueryTransformationLog,
  LEGAL_TOPICS,
  JURISDICTION_KEYWORDS,
} from '../types/queryTransformation';
import { getQueryTransformationPrompt } from '../prompts/queryTransformationPrompts';
import { getDefaultModel } from '../utils/modelUtils';
import logger from '../utils/logger';

// Lazy import to avoid circular dependencies
let aiService: any = null;
async function getAIService() {
  if (!aiService) {
    aiService = (await import('./aiService')).default;
  }
  return aiService;
}

/**
 * Main transformation function using GPT-5
 */
export async function transformQuery(
  rawQuery: string,
  context?: ConversationContext,
  useLLM: boolean = true
): Promise<QuerySpec> {
  logger.info('🔄 Starting query transformation:', {
    rawQuery: rawQuery.substring(0, 100) + (rawQuery.length > 100 ? '...' : ''),
    hasContext: !!context,
    contextMessages: context?.recentMessages?.length || 0,
    contextDocs: context?.attachedDocuments?.length || 0,
    useLLM,
  });

  // Check cache first using query fingerprint
  // Create a temporary QuerySpec for fingerprinting (will be replaced by actual result)
  const tempQuerySpec: QuerySpec = {
    intent: 'GENERAL_QA',
    query_text: rawQuery,
    confidence: 0.5
  };
  
  // Generate context hash for cache key
  const contextHash = context 
    ? JSON.stringify({
        messages: context.recentMessages?.length || 0,
        docs: context.attachedDocuments?.map(d => d.docId).sort() || []
      })
    : 'default';
  
  const { generateQueryCacheKey } = await import('../utils/queryFingerprinting');
  const cacheKey = generateQueryCacheKey(tempQuerySpec, contextHash);
  
  // Try to get from cache (if caching service supports QuerySpec caching)
  // Note: This is a placeholder - actual caching would need to be implemented in ragCacheService
  // For now, we'll proceed with transformation and cache the result
  
  let querySpec: QuerySpec;
  
  if (useLLM) {
    // Three-step process: Extract identifiers, extract parties, then build QuerySpec
    logger.info('🔄 Step 1: Extracting identifiers from query...');
    const exactCodes = await extractIdentifiers(rawQuery);
    
    logger.info('🔄 Step 2: Extracting parties from query...');
    const parties = await extractParties(rawQuery);
    
    logger.info('🔄 Step 2b: Extracting discovery entities from query...');
    const discoveryEntities = await extractDiscoveryEntities(rawQuery);
    
    logger.info('🔄 Step 3: Building QuerySpec with extracted entities...');
    querySpec = await buildQuerySpecWithCodes(rawQuery, exactCodes, parties, discoveryEntities, context);
  } else {
    // Fallback to pattern-based transformation
    const intent = interpretIntent(rawQuery, context);
    const entities = extractEntities(rawQuery, context, intent);
    const normalized = normalize(rawQuery, entities, intent);
    querySpec = validateAndFallback(normalized, intent);
    
    logger.info('✅ Query transformation complete (pattern-based):', {
      intent: querySpec.intent,
      confidence: querySpec.confidence,
    });
  }
  
  // Cache the result using fingerprint (would need to implement in ragCacheService)
  // For now, log the cache key for future implementation
  logger.debug('🔑 Query transformation cache key:', {
    cacheKey: cacheKey.substring(0, 32) + '...',
    fingerprint: (await import('../utils/queryFingerprinting')).generateQueryFingerprint(querySpec).substring(0, 16) + '...'
  });
  
  return querySpec;
}

/**
 * Step 1: Dedicated identifier extraction
 * Production-grade hybrid approach: Regex (fast, deterministic) + LLM (edge cases)
 * This ensures 100% reliability for common patterns while catching edge cases
 */
async function extractIdentifiers(rawQuery: string): Promise<string[]> {
  logger.debug('🔍 Starting identifier extraction for query:', rawQuery.substring(0, 200));
  
  // Step 1: Run regex extraction first (fast, deterministic, reliable)
  const regexCodes = extractIdentifiersWithRegex(rawQuery);
  logger.info('🔍 Regex extraction found:', {
    codesFound: regexCodes.length,
    codes: regexCodes.length > 0 ? regexCodes : 'NONE'
  });
  if (regexCodes.length > 0) {
    logger.info('   Regex codes:', regexCodes.join(', '));
  }

  // Step 2: Run LLM extraction in parallel (catches edge cases regex might miss)
  let llmCodes: string[] = [];
  try {
    llmCodes = await extractIdentifiersWithLLM(rawQuery);
    logger.info('🤖 LLM extraction found:', {
      codesFound: llmCodes.length,
      codes: llmCodes.length > 0 ? llmCodes : 'NONE'
    });
    if (llmCodes.length > 0) {
      logger.info('   LLM codes:', llmCodes.join(', '));
    }
  } catch (error) {
    logger.warn('⚠️ LLM extraction failed, using regex results only:', error);
  }

  // Step 3: Merge results intelligently (union, with validation)
  const allCodes = new Set<string>();
  
  // Add regex codes (trusted, deterministic)
  regexCodes.forEach(code => {
    allCodes.add(code);
    logger.debug(`   ✓ Added regex code: "${code}"`);
  });
  
  // Add LLM codes that are validated (must appear in query)
  llmCodes.forEach(code => {
    // Validate: code must appear in query (case-insensitive for safety)
    if (rawQuery.toUpperCase().includes(code.toUpperCase())) {
      allCodes.add(code);
      logger.debug(`   ✓ Added LLM code: "${code}"`);
    } else {
      logger.warn(`⚠️ LLM hallucinated code filtered: "${code}" (not in query)`);
    }
  });

  const finalCodes = Array.from(allCodes);
  
  logger.info('✅ Identifier extraction complete (hybrid):', {
    regexFound: regexCodes.length,
    llmFound: llmCodes.length,
    finalCount: finalCodes.length,
    codes: finalCodes.length > 0 ? finalCodes : 'NONE',
    method: regexCodes.length > 0 ? 'regex+llm' : 'llm-only'
  });
  
  if (finalCodes.length > 0) {
    logger.info(`   ✅ Final extracted codes: [${finalCodes.join(', ')}]`);
    console.log(`   ✅ Final extracted codes: [${finalCodes.join(', ')}]`);
  } else {
    logger.warn('⚠️ No identifiers extracted from query:', rawQuery.substring(0, 200));
    console.warn('⚠️ No identifiers extracted from query');
  }

  return finalCodes;
}

/**
 * Regex-based identifier extraction (fast, deterministic, production-grade)
 * This catches 95%+ of common patterns reliably
 */
function extractIdentifiersWithRegex(rawQuery: string): string[] {
  const matches: string[] = [];
  
  // Pattern 1: Specification codes and PO numbers like MS16995-10B, MS16995-20, SEA201113A
  // 2+ letters, 3+ digits, optionally followed by more alphanumeric/dashes
  // Use word boundaries or whitespace to ensure we get the full code
  const specCodePattern = /\b([A-Z]{2,}\d{3,}[A-Z0-9-]*)\b/gi;
  let specMatch;
  while ((specMatch = specCodePattern.exec(rawQuery)) !== null) {
    const code = specMatch[1]; // Get the captured group
    const upper = code.toUpperCase();
    
    // Exclude common words that match the pattern
    const exclude = ['ELECTRONICS', 'PURCHASE', 'ORDER', 'INVOICE', 'DOCUMENT', 
                     'NUMBER', 'AMOUNT', 'QUANTITY', 'SPECIFICATION', 'PROVIDE',
                     'DELIVERY', 'TOTAL', 'ORDERED', 'PART', 'REFERENCE', 'ISSUED'];
    const isExcluded = exclude.some(word => upper.includes(word));
    
    // Must contain both letters and digits, and be at least 6 chars
    const hasLetters = /[A-Z]/.test(upper);
    const hasDigits = /\d/.test(upper);
    
    if (!isExcluded && code.length >= 6 && hasLetters && hasDigits) {
      matches.push(code);
    }
  }
  
  // Pattern 2: PO numbers after "PO" or "purchase order" (more specific)
  // Match "PO" or "purchase order" followed by the code
  const poPattern = /(?:^|\s)(?:PO|purchase\s+order)\s+([A-Z]{2,}\d{3,}[A-Z0-9-]*|[A-Z]{1,2}\d{6,}[A-Z0-9-]*)/gi;
  let poMatch;
  while ((poMatch = poPattern.exec(rawQuery)) !== null) {
    const code = poMatch[1]; // Get the captured group
    if (code && code.length >= 6 && /[A-Z]/.test(code) && /\d/.test(code)) {
      matches.push(code);
    }
  }
  
  // Pattern 3: Invoice numbers like A2021080016
  const invoicePattern = /\b(A\d{10,})\b/gi;
  let invoiceMatch;
  while ((invoiceMatch = invoicePattern.exec(rawQuery)) !== null) {
    matches.push(invoiceMatch[1]);
  }
  
  // Pattern 4: Case numbers like 2:19-cv-00321
  const caseNumberPattern = /\b(\d+:\d+-[a-z]+-\d+)\b/gi;
  let caseMatch;
  while ((caseMatch = caseNumberPattern.exec(rawQuery)) !== null) {
    matches.push(caseMatch[1]);
  }
  
  // Pattern 5: Email addresses (e.g., sales@assuredcomponents.com, roy@airtechus.com)
  // Extract emails as identifiers for email-specific queries
  const emailPattern = /\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Z|a-z]{2,})\b/gi;
  let emailMatch;
  while ((emailMatch = emailPattern.exec(rawQuery)) !== null) {
    const email = emailMatch[1];
    // Validate it's a real email format (not just a pattern match)
    if (email.includes('@') && email.includes('.') && email.length > 5) {
      matches.push(email);
      logger.debug(`   ✓ Extracted email identifier: "${email}"`);
    }
  }
  
  // Pattern 6: Generic alphanumeric codes (standalone, not part of words)
  // This catches codes that might not have been caught by other patterns
  // More general pattern: any mix of letters and digits
  const genericIdPattern = /\b([A-Z]{1,}\d{2,}[A-Z0-9-]*|[A-Z]{2,}\d{1,}[A-Z0-9-]*)\b/gi;
  let genericMatch;
  while ((genericMatch = genericIdPattern.exec(rawQuery)) !== null) {
    const code = genericMatch[1];
    const upper = code.toUpperCase();
    
    // Must have BOTH letters and digits (core requirement)
    const hasLetters = /[A-Z]/.test(upper);
    const hasDigits = /\d/.test(upper);
    if (!hasLetters || !hasDigits) continue;
    
    // Exclude semantic words (these are regular words, not identifiers)
    const exclude = ['ELECTRONICS', 'PURCHASE', 'ORDER', 'INVOICE', 'DOCUMENT', 
                     'NUMBER', 'AMOUNT', 'QUANTITY', 'SPECIFICATION', 'PROVIDE',
                     'DELIVERY', 'TOTAL', 'ORDERED', 'PART', 'REFERENCE', 'ISSUED',
                     'ASSOCIATED', 'IDENTIFY', 'LOCATE', 'FIND', 'SHOW', 'GET',
                     'SEARCH', 'DISPLAY', 'LIST', 'MENTION', 'DOCUMENTS', 'INVOICES'];
    const isExcluded = exclude.some(word => upper.includes(word));
    if (isExcluded) continue;
    
    // Minimum length and ratio checks
    if (code.length < 5) continue;
    
    // Check letter-to-digit ratio (too many digits = likely date/number, too many letters = likely word)
    const letterCount = (code.match(/[A-Z]/gi) || []).length;
    const digitCount = (code.match(/\d/g) || []).length;
    const totalChars = code.length;
    
    if (digitCount / totalChars > 0.8) continue; // Mostly digits = date/number
    if (letterCount / totalChars > 0.7) continue; // Mostly letters = word
    
    matches.push(code);
  }
  
  // Remove duplicates and preserve original case
  const uniqueMatches = Array.from(new Set(matches));
  
  // Final validation: ensure they actually appear in the query (case-insensitive)
  const validatedMatches = uniqueMatches.filter(code => {
    const codeInQuery = rawQuery.toUpperCase().includes(code.toUpperCase());
    if (!codeInQuery) {
      logger.warn(`⚠️ Regex extracted code not found in query: "${code}"`);
    }
    return codeInQuery;
  });
  
  logger.debug('🔍 Regex extraction details:', {
    rawQuery: rawQuery.substring(0, 100),
    allMatches: matches,
    uniqueMatches: uniqueMatches,
    validatedMatches: validatedMatches
  });
  
  return validatedMatches;
}

/**
 * LLM-based identifier extraction (catches edge cases)
 * Uses conceptual understanding, not pattern matching
 */
async function extractIdentifiersWithLLM(rawQuery: string): Promise<string[]> {
  const service = await getAIService();
  
  // Conceptual prompt - teaches the LLM to understand what an identifier IS
  const extractorPrompt = `You are an intelligent identifier extractor. Your task is to identify unique alphanumeric codes/identifiers in the query.

## What is an Identifier?

An identifier is a **unique alphanumeric code** that serves as a reference number for documents, orders, invoices, parts, cases, or other entities. Think of it like a human would:

**Key Characteristics:**
1. **Contains BOTH letters AND numbers** - This is the most important rule. Identifiers mix letters and digits (e.g., "SEA201113A", "MS16995-10B", "PO2205000065")
2. **Not a regular word** - Identifiers are NOT semantic words like "screws", "bolts", "purchase", "order", "invoice", "electronics"
3. **Structured format** - Usually follows patterns like:
   - Letters followed by digits (SEA201113A, ABC123)
   - Letters-digits-letters (MS16995-10B)
   - Prefix + numbers (PO2205000065, INV-2023-001)
   - Case numbers (2:19-cv-00321)
4. **Standalone token** - An identifier is a complete token, not part of a word
5. **Preserves exact format** - Extract EXACTLY as written (case, hyphens, colons, etc.)

## How to Identify Identifiers:

**DO Extract:**
- "SEA201113A" → identifier (letters + digits)
- "MS16995-10B" → identifier (letters + digits + dash + digits + letter)
- "PO2205000065" → identifier (letters + digits)
- "A2021080016" → identifier (letter + many digits)
- "2:19-cv-00321" → identifier (digits + colon + digits + dash + letters + dash + digits)
- "INV-2023-001" → identifier (letters + dash + digits + dash + digits)
- "sales@assuredcomponents.com" → identifier (email address - contains @ and domain)
- "roy@airtechus.com" → identifier (email address)

**DON'T Extract:**
- "screws" → regular word (no digits)
- "bolts" → regular word (no digits)
- "purchase order" → regular phrase (no digits)
- "SE-A ELECTRONICS" → company name (contains "ELECTRONICS" which is a semantic word)
- "invoice" → regular word (no digits)
- "specification" → regular word (no digits)

## Extraction Rules:

1. **Scan the query** for tokens that contain BOTH letters AND digits
2. **Validate** that it's not a semantic word (exclude if it contains common business/legal words like "ELECTRONICS", "PURCHASE", "ORDER", "INVOICE", "DOCUMENT", "NUMBER", "AMOUNT", "QUANTITY")
3. **Extract exactly** as it appears (preserve case, hyphens, colons, etc.)
4. **Return all matches** - if multiple identifiers exist, extract all of them

## Your Task:

Analyze this query and extract ALL identifiers:
"${rawQuery}"

Return ONLY valid JSON in this exact format:
{ "exactCodes": string[] }

If no identifiers are found, return: { "exactCodes": [] }`;

  try {
    const response = await service.chat([
      { 
        role: 'system', 
        content: 'You are a precise identifier extractor. You MUST return only valid JSON. Follow the examples exactly.' 
      },
      { role: 'user', content: extractorPrompt }
    ], {
      model: getDefaultModel(),
      temperature: 0, // Deterministic extraction
      maxTokens: 500, // Limit response size
      operation: 'identifier-extraction'
    });

    // Parse JSON response (handle markdown code blocks)
    let jsonText = response.text.trim();
    
    // Remove markdown code blocks if present
    if (jsonText.startsWith('```')) {
      jsonText = jsonText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    }
    
    const jsonMatch = jsonText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      logger.warn('⚠️ No JSON found in LLM identifier extraction response');
      return [];
    }

    const result = JSON.parse(jsonMatch[0]);
    const exactCodes = Array.isArray(result.exactCodes) ? result.exactCodes : [];

    // Validate: filter out codes that don't appear in query
    const validatedCodes = exactCodes.filter((code: string) => {
      if (typeof code !== 'string' || code.length === 0) {
        return false;
      }
      // Case-insensitive check for safety
      const codeInQuery = rawQuery.toUpperCase().includes(code.toUpperCase());
      if (!codeInQuery) {
        logger.warn(`⚠️ LLM hallucinated code filtered: "${code}" (not in query)`);
      }
      return codeInQuery;
    });

    return validatedCodes;
  } catch (error) {
    logger.error('❌ LLM identifier extraction failed:', error);
    // Don't throw - return empty array so regex results can still be used
    return [];
  }
}

/**
 * Step 2: Extract parties (entity names like companies, organizations, people)
 * These should be searched in the "parties" field in OpenSearch
 */
async function extractParties(rawQuery: string): Promise<string[]> {
  const service = await getAIService();
  const extractorPrompt = `You are a party/entity extractor for a legal/financial document system.

Your ONLY job is to find entity names in the user query that represent:
- Company names (e.g., "SE-A ELECTRONICS", "Air Rover", "ACME Corp")
- Organization names
- Person names (when they represent parties in legal/business contexts)
- Vendor names, supplier names, customer names

Rules:
- These are typically proper nouns or company names
- They may contain spaces, hyphens, or special characters
- They are NOT codes/identifiers (those contain letters AND digits like "SEA201113A")
- Only include entities that appear EXACTLY in the user query
- Do NOT change their casing or formatting
- If there are no such entities, return an empty array

Examples:
- "SE-A ELECTRONICS" → party
- "Air Rover" → party
- "SEA201113A" → NOT a party (this is an identifier)
- "MS16995-10B" → NOT a party (this is an identifier)

Return JSON ONLY, with this shape:
{ "parties": string[] }

Now process the following user query:

"${rawQuery}"`;

  try {
    const response = await service.chat([
      { role: 'system', content: 'You are a precise party/entity extractor. Return only valid JSON.' },
      { role: 'user', content: extractorPrompt }
    ], {
      model: getDefaultModel(),
      temperature: 0, // Deterministic extraction
      operation: 'party-extraction'
    });

    // Parse JSON response
    const jsonMatch = response.text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      logger.warn('⚠️ No JSON found in party extraction response');
      return [];
    }

    const result = JSON.parse(jsonMatch[0]);
    let parties = Array.isArray(result.parties) ? result.parties : [];

    // Hardening: filter out any parties that don't actually appear in the query
    parties = parties.filter((party: string) => {
      const partyInQuery = rawQuery.includes(party);
      if (!partyInQuery) {
        logger.warn(`⚠️ Filtered out hallucinated party: "${party}" (not in query)`);
      }
      return partyInQuery;
    });

    logger.info('✅ Party extraction complete:', {
      partiesFound: parties.length,
      parties: parties
    });

    return parties;
  } catch (error) {
    logger.error('❌ Party extraction failed:', error);
    return [];
  }
}

/**
 * Step 2b: Extract Discovery Layer entities (events, incidents, specialized people)
 */
async function extractDiscoveryEntities(rawQuery: string): Promise<{
  events: string[];
  incidents: string[];
  people_involved: string[];
  emails_involved: string[];
  citations: string[];
  temporal: { before?: string; after?: string };
}> {
  const service = await getAIService();
  const extractorPrompt = `You are a legal discovery entity extractor.
Your task is to identify specific legal entities in the user query that map to our Discovery Layer.

Categories:
1. EVENTS: Significant occurrences mentioned (e.g., "fire", "merger hearing", "board meeting", "signing", "closing").
2. INCIDENTS: Specific negative or legal events (e.g., "data breach", "accident", "theft", "harassment claim", "leak").
3. PEOPLE_INVOLVED: Individuals mentioned who are NOT primary parties.
4. EMAILS_INVOLVED: Specific email addresses.
5. CITATIONS: Cross-references to other documents or exhibits (e.g., "Exhibit A", "Ref: DOC-123").
6. TEMPORAL: Relative temporal context (e.g., "before the signing", "after the breach").

Rules:
- Extract EXACTLY as written in the query.
- Only include specific entities, not generic categories (unless the category is the specific target).
- Return an empty array if none are found.

Return JSON ONLY:
{
  "events": string[],
  "incidents": string[],
  "people_involved": string[],
  "emails_involved": string[],
  "citations": string[],
  "temporal": { "before": string | null, "after": string | null }
}

User Query: "${rawQuery}"`;

  try {
    const response = await service.chat([
      { role: 'system', content: 'You are a precise discovery entity extractor. Return only valid JSON.' },
      { role: 'user', content: extractorPrompt }
    ], {
      model: getDefaultModel(),
      temperature: 0,
      operation: 'discovery-extraction'
    });

    const jsonMatch = response.text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return { events: [], incidents: [], people_involved: [], emails_involved: [], citations: [], temporal: {} };

    const result = JSON.parse(jsonMatch[0]);
    const final = {
      events: Array.isArray(result.events) ? result.events : [],
      incidents: Array.isArray(result.incidents) ? result.incidents : [],
      people_involved: Array.isArray(result.people_involved) ? result.people_involved : [],
      emails_involved: Array.isArray(result.emails_involved) ? result.emails_involved : [],
      citations: Array.isArray(result.citations) ? result.citations : [],
      temporal: result.temporal || {}
    };
    
    logger.info('✅ Discovery entity extraction complete:', final);
    return final;
  } catch (error) {
    logger.error('❌ Discovery entity extraction failed:', error);
    return { events: [], incidents: [], people_involved: [], emails_involved: [], citations: [], temporal: {} };
  }
}

/**
 * Step 3: Build QuerySpec with forced exactCodes and parties
 * This call focuses on taskType, retrieval characteristics, and MUST use the provided exactCodes and parties
 */
async function buildQuerySpecWithCodes(
  rawQuery: string,
  exactCodes: string[],
  parties: string[],
  discoveryEntities: {
    events: string[];
    incidents: string[];
    people_involved: string[];
    emails_involved: string[];
    citations: string[];
    temporal: { before?: string; after?: string };
  },
  context?: ConversationContext
): Promise<QuerySpec> {
  const service = await getAIService();
  
  // Build context string
  let contextString = '';
  if (context?.recentMessages && context.recentMessages.length > 0) {
    const recentMessages = context.recentMessages.slice(-3);
    const recentContext = recentMessages.map(msg => 
      `${msg.type}: ${msg.content}`
    ).join('\n');
    contextString = `\n\nRecent conversation (last ${recentMessages.length} messages):\n${recentContext}`;
  }
  
  if (context?.attachedDocuments && context.attachedDocuments.length > 0) {
    const docNames = context.attachedDocuments.map(doc => doc.docName).join(', ');
    contextString += `\n\nAttached documents: ${docNames}`;
  }

  // Strict prompt that forces exactCodes
  const systemPrompt = `You are a query analyzer for a legal/financial RAG system.

The user query is:
"${rawQuery}"

We have ALREADY extracted these exact codes/identifiers from the query:
${JSON.stringify(exactCodes, null, 2)}

We have ALREADY extracted these parties/entities from the query:
${JSON.stringify(parties, null, 2)}

We have ALREADY extracted these discovery entities from the query:
${JSON.stringify(discoveryEntities, null, 2)}

You MUST:
- Respect the provided exactCodes as-is (these are identifiers like PO numbers, invoice numbers, part codes).
- Respect the provided parties as-is (these are entity names like companies, organizations).
- Do NOT invent new codes or parties.
- Do NOT change or drop any of the codes or parties.
- Set exactIdentifiers to exactly: ${JSON.stringify(exactCodes)}
- Set parties to exactly: ${JSON.stringify(parties)} (or null if empty)

Safety rules to prevent OpenSearch clause explosion:
- If exactIdentifiers.length > 0:
  - retrievalCharacteristics.disableQueryExpansion = true
  - retrievalCharacteristics.useShouldClause = false
  - retrievalCharacteristics.useDeterministicMode = true
  - retrievalCharacteristics.minimumShouldMatch = null
- If query_text length > 180 OR intent is LISTING_REPORT:
  - retrievalCharacteristics.disableQueryExpansion = true
- Keep arrays small:
  - topics max 5, case_names max 3, filters.doc_types max 5
- Do NOT add extra inferred topics/filters if confidence < 0.7.

Your job is to return a QuerySpec with this EXACT structure:

{
  "intent": "SPECIFIC_CASE_LOOKUP" | "COUNTRY_CASES" | "TOPIC_SEARCH" | "MATTER_SUMMARY" | "SIMILAR_CASES" | "GENERAL_QA" | "LISTING_REPORT",
  "query_text": "original user text (keep as-is)",
  "parties": ["party names"] or null,
  "case_names": ["case names"] or null,
  "jurisdictions": ["IN", "KR"] or null,
  "countries": ["India", "South Korea"] or null,
  "topics": ["data privacy"] or null,
  "date_range": { "from_year": 2010, "to_year": 2025 } or null,
  "filters": {
    "doc_types": ["invoice", "purchase_order"] or null
  } or null,
  "limit": 30,
  "confidence": 0.82,
  "exactIdentifiers": ${JSON.stringify(exactCodes)},
  "retrievalCharacteristics": {
    "requiresExhaustiveRetrieval": true or false,
    "needsStructuredOutput": true or false,
    "maxRetrievalSize": 1000 or null,
    "deterministicSort": true or false,
    "disableQueryExpansion": true or false,
    "temperature": 0 or null,
    "useDeterministicMode": true or false,
    "useShouldClause": true or false,
    "minimumShouldMatch": 1 or null
  },
  "discovery": {
    "citations": ["Ref: DOC-123"] or null,
    "temporal": { "before": "Event A", "after": "Event B" } or null
  }
}

Rules:
- intent = "LISTING_REPORT" if the query asks to "locate all invoices/POs" and then report fields.
- requiresExhaustiveRetrieval = true when the question asks for "all" documents.
- needsStructuredOutput = true when the user wants per-document or per-part fields.
- useDeterministicMode = true if intent is LISTING_REPORT AND exactIdentifiers.length > 0.
- useShouldClause = true for flexible matching (default).
- exactIdentifiers MUST be exactly: ${JSON.stringify(exactCodes)}

Return ONLY valid JSON. No explanations.`;

  const userPrompt = `Analyze this query and extract the structured information.${contextString}`;

  try {
    const response = await service.chat([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ], {
      model: getDefaultModel(),
      temperature: 0.1, // Low temperature for consistent extraction
      operation: 'query-analysis'
    });

    // Parse JSON response
    let llmResult: any;
    try {
      // Extract JSON from response (might have markdown code blocks)
      const jsonMatch = response.text.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        llmResult = JSON.parse(jsonMatch[0]);
        logger.info('🔍 LLM Result:', JSON.stringify(llmResult, null, 2));
      } else {
        throw new Error('No JSON found in response');
      }
    } catch (parseError) {
      logger.error('❌ Failed to parse LLM response:', parseError);
      logger.error('Response text:', response.text);
      // Fallback to pattern-based
      return await transformQuery(rawQuery, context, false);
    }

    // ✅ FIX: Normalize field names - LLM may return queryText (camelCase) instead of query_text (snake_case)
    if (llmResult.queryText && !llmResult.query_text) {
      llmResult.query_text = llmResult.queryText;
      logger.info('✅ Normalized queryText → query_text in LLM response');
    }

    // Extract doc_refs from context
    const docRefs: string[] = [];
    if (context?.attachedDocuments) {
      for (const doc of context.attachedDocuments) {
        docRefs.push(doc.docId);
      }
    }
    if (context?.activeDocuments) {
      for (const doc of context.activeDocuments) {
        if (!docRefs.includes(doc.docId)) {
          docRefs.push(doc.docId);
        }
      }
    }

    // Build QuerySpec from LLM result
    // ✅ CRITICAL: Always use original rawQuery as fallback to preserve user's original query
    const querySpec: QuerySpec = {
      intent: llmResult.intent || 'GENERAL_QA',
      query_text: llmResult.query_text || rawQuery, // Keep original user text - CRITICAL for search
      confidence: Math.max(0, Math.min(1, llmResult.confidence || 0.7)),
    };
    
    // ✅ Safety check: Ensure query_text is never empty
    if (!querySpec.query_text || querySpec.query_text.trim().length === 0) {
      logger.warn('⚠️ query_text is empty, using rawQuery as fallback');
      querySpec.query_text = rawQuery;
    }

    if (llmResult.parties && Array.isArray(llmResult.parties) && llmResult.parties.length > 0) {
      querySpec.parties = llmResult.parties;
    }
    if (llmResult.case_names && Array.isArray(llmResult.case_names) && llmResult.case_names.length > 0) {
      querySpec.case_names = llmResult.case_names;
    }
    if (llmResult.jurisdictions && Array.isArray(llmResult.jurisdictions) && llmResult.jurisdictions.length > 0) {
      querySpec.jurisdictions = llmResult.jurisdictions;
    }
    if (llmResult.countries && Array.isArray(llmResult.countries) && llmResult.countries.length > 0) {
      querySpec.countries = llmResult.countries;
    }
    if (llmResult.topics && Array.isArray(llmResult.topics) && llmResult.topics.length > 0) {
      querySpec.topics = llmResult.topics;
    }
    
    // Discovery Layer Integration
    if (llmResult.discovery || discoveryEntities.citations.length > 0 || Object.keys(discoveryEntities.temporal).length > 0) {
      querySpec.discovery = {
        citations: llmResult.discovery?.citations || (discoveryEntities.citations.length > 0 ? discoveryEntities.citations : undefined),
        temporal: llmResult.discovery?.temporal || (Object.keys(discoveryEntities.temporal).length > 0 ? discoveryEntities.temporal : undefined)
      };
      // Clean up if empty
      if (!querySpec.discovery.citations && !querySpec.discovery.temporal) {
        delete querySpec.discovery;
      }
    }
    if (docRefs.length > 0) {
      querySpec.doc_refs = docRefs;
    }
    if (llmResult.date_range && (llmResult.date_range.from_year || llmResult.date_range.to_year || llmResult.date_range.from_date || llmResult.date_range.to_date)) {
      querySpec.date_range = {
        from_year: llmResult.date_range.from_year,
        to_year: llmResult.date_range.to_year,
        from_date: llmResult.date_range.from_date,
        to_date: llmResult.date_range.to_date,
      };
    }
    if (llmResult.filters) {
      querySpec.filters = {
        must_have_full_text: llmResult.filters.must_have_full_text || false,
        languages: llmResult.filters.languages || undefined,
        doc_types: llmResult.filters.doc_types || undefined,
        file_extensions: llmResult.filters.file_extensions || undefined,
      };
      // Remove filters if all fields are empty
      if (!querySpec.filters.must_have_full_text && !querySpec.filters.languages && !querySpec.filters.doc_types && !querySpec.filters.file_extensions) {
        delete querySpec.filters;
      }
    }
    if (llmResult.similar_to_doc_id) {
      querySpec.similar_to_doc_id = llmResult.similar_to_doc_id;
    } else if (llmResult.intent === 'SIMILAR_CASES') {
      querySpec.similar_to_doc_id = null;
    }
    if (llmResult.limit && typeof llmResult.limit === 'number' && llmResult.limit > 0) {
      querySpec.limit = Math.min(llmResult.limit, 100); // Cap at 100
    } else {
      querySpec.limit = 30; // Default limit
    }
    if (llmResult.notes) {
      querySpec.notes = llmResult.notes;
    }
    
    // ✅ Extract page number from query if present
    const pageMatch = rawQuery.match(/\b(?:page|p\.|pg)\s*(\d+)\b/i);
    if (pageMatch) {
      querySpec.page_number = parseInt(pageMatch[1], 10);
      logger.info(`📄 Detected page number filter: ${querySpec.page_number}`);
    } else if (llmResult.page_number) {
      querySpec.page_number = llmResult.page_number;
    }
    
    // ✅ Geographic filter detection (for customer location filtering)
    // Detect patterns like "Korean customer", "customer in Korea", "supplied to Korean company"
    const geographicPatterns: Array<{ pattern: RegExp; country: string }> = [
      // Korea/Korean
      { pattern: /korean\s+customer/i, country: 'Korea' },
      { pattern: /customer.*korea/i, country: 'Korea' },
      { pattern: /korea.*customer/i, country: 'Korea' },
      { pattern: /supplied\s+to\s+korea/i, country: 'Korea' },
      { pattern: /korean\s+company/i, country: 'Korea' },
      // China/Chinese
      { pattern: /chinese\s+customer/i, country: 'China' },
      { pattern: /customer.*china/i, country: 'China' },
      { pattern: /china.*customer/i, country: 'China' },
      { pattern: /supplied\s+to\s+china/i, country: 'China' },
      // USA/American
      { pattern: /american\s+customer/i, country: 'USA' },
      { pattern: /customer.*(?:usa|united\s+states)/i, country: 'USA' },
      { pattern: /(?:usa|united\s+states).*customer/i, country: 'USA' },
      { pattern: /supplied\s+to\s+(?:usa|united\s+states)/i, country: 'USA' },
    ];
    
    for (const { pattern, country } of geographicPatterns) {
      if (pattern.test(rawQuery)) {
        querySpec.additionalFilters = {
          geographic: country,
          geographicMatchType: 'customer_address' // Default to checking customer address
        };
        logger.info(`🌍 Detected geographic filter: ${country} (checking customer address)`);
        break; // Only apply first match
      }
    }
    
    // If LLM provided countries but no geographic filter detected, and query mentions "customer"
    // Use the first country as geographic filter
    if (!querySpec.additionalFilters?.geographic && querySpec.countries && querySpec.countries.length > 0) {
      if (/customer|client|company/i.test(rawQuery)) {
        const country = querySpec.countries[0];
        querySpec.additionalFilters = {
          geographic: country,
          geographicMatchType: 'customer_address'
        };
        logger.info(`🌍 Detected geographic filter from countries: ${country} (checking customer address)`);
      }
    }

    // FORCE exactIdentifiers from Step 1 (don't trust LLM to preserve them)
    querySpec.exactIdentifiers = exactCodes;
    logger.info('✅ Forced exactIdentifiers from Step 1:', {
      identifiers: exactCodes,
      count: exactCodes.length,
      codes: exactCodes.length > 0 ? exactCodes.join(', ') : 'NONE'
    });
    if (exactCodes.length > 0) {
      logger.info(`   ✅ Set exactIdentifiers to: [${exactCodes.join(', ')}]`);
      console.log(`   ✅ Set exactIdentifiers to: [${exactCodes.join(', ')}]`);
    } else {
      logger.warn('   ⚠️ WARNING: exactCodes array is EMPTY when setting QuerySpec!');
      console.warn('   ⚠️ WARNING: exactCodes array is EMPTY when setting QuerySpec!');
    }
    
    // Validate LLM didn't change them
    if (llmResult.exactIdentifiers && Array.isArray(llmResult.exactIdentifiers)) {
      const llmCodes = llmResult.exactIdentifiers;
      const codesMatch = JSON.stringify(llmCodes.sort()) === JSON.stringify(exactCodes.sort());
      if (!codesMatch) {
        logger.warn('⚠️ LLM changed exactIdentifiers, using Step 1 extraction instead:', {
          llmProvided: llmCodes,
          step1Extracted: exactCodes
        });
      }
    }

    // FORCE parties from Step 2 (don't trust LLM to preserve them)
    if (parties.length > 0) {
      querySpec.parties = parties;
      logger.info('✅ Forced parties from Step 2:', {
        parties: parties,
        count: parties.length
      });
    } else {
      // Clear parties if empty
      querySpec.parties = undefined;
    }
    
    // Validate LLM didn't change parties
    if (llmResult.parties && Array.isArray(llmResult.parties)) {
      const llmParties = llmResult.parties;
      const partiesMatch = JSON.stringify(llmParties.sort()) === JSON.stringify(parties.sort());
      if (!partiesMatch && parties.length > 0) {
        logger.warn('⚠️ LLM changed parties, using Step 2 extraction instead:', {
          llmProvided: llmParties,
          step2Extracted: parties
        });
      }
    }

    // FORCE discovery entities from Step 2b
    if (discoveryEntities.events.length > 0) querySpec.events = discoveryEntities.events;
    if (discoveryEntities.incidents.length > 0) querySpec.incidents = discoveryEntities.incidents;
    if (discoveryEntities.people_involved.length > 0) querySpec.people_involved = discoveryEntities.people_involved;
    if (discoveryEntities.emails_involved.length > 0) querySpec.emails_involved = discoveryEntities.emails_involved;

    logger.info('✅ Discovery entities forced:', {
      events: querySpec.events?.length || 0,
      incidents: querySpec.incidents?.length || 0,
      people: querySpec.people_involved?.length || 0
    });

    // Extract and validate retrieval characteristics
    if (llmResult.retrievalCharacteristics) {
      const rc = llmResult.retrievalCharacteristics;
      const exactIdentifiers = (querySpec.exactIdentifiers && Array.isArray(querySpec.exactIdentifiers)) ? querySpec.exactIdentifiers : [];
      
      const characteristics: import('../types/queryTransformation').RetrievalCharacteristics = {
        requiresExhaustiveRetrieval: rc.requiresExhaustiveRetrieval === true,
        needsStructuredOutput: rc.needsStructuredOutput === true,
        maxRetrievalSize: typeof rc.maxRetrievalSize === 'number' && rc.maxRetrievalSize > 0
          ? rc.maxRetrievalSize
          : (rc.requiresExhaustiveRetrieval === true ? 1000 : 50),
        deterministicSort: rc.deterministicSort === true || rc.requiresExhaustiveRetrieval === true || rc.needsStructuredOutput === true,
        disableQueryExpansion: rc.disableQueryExpansion === true || (exactIdentifiers.length > 0),
        temperature: typeof rc.temperature === 'number'
          ? rc.temperature
          : (rc.requiresExhaustiveRetrieval === true || rc.needsStructuredOutput === true ? 0 : undefined),
        useDeterministicMode: rc.useDeterministicMode === true || 
          (llmResult.intent === 'LISTING_REPORT') ||
          (rc.requiresExhaustiveRetrieval === true && 
           exactIdentifiers.length > 0 && 
           rc.needsStructuredOutput === true),
        // Query structure flags
        partiesInMust: rc.partiesInMust === true,
        identifiersInMust: rc.identifiersInMust === true,
        useShouldClause: rc.useShouldClause !== false, // Default to true
        minimumShouldMatch: typeof rc.minimumShouldMatch === 'number' && rc.minimumShouldMatch > 0
          ? rc.minimumShouldMatch
          : 1, // Default to 1
      };

      // ✅ Safety: force exhaustive retrieval when the query asks for "all/every" and multiple fields
      const qLower = (querySpec.query_text || '').toLowerCase();
      const needsAll = /\b(all|every|each)\b/.test(qLower);
      const mentionsStructuredFields = /\b(part number|quantity|manufacturer|amount|total|price|invoice|purchase order)\b/i.test(querySpec.query_text || '');
      if (needsAll && mentionsStructuredFields) {
        characteristics.requiresExhaustiveRetrieval = true;
        characteristics.maxRetrievalSize = Math.max(characteristics.maxRetrievalSize || 0, 1000);
        characteristics.deterministicSort = true;
      }

      querySpec.retrievalCharacteristics = characteristics;
    }

    // Validate and apply fallback if needed
    logger.info('🔍 Before validateAndFallback - querySpec.exactIdentifiers:', {
      hasExactIdentifiers: !!querySpec.exactIdentifiers,
      isArray: Array.isArray(querySpec.exactIdentifiers),
      length: querySpec.exactIdentifiers?.length || 0,
      values: querySpec.exactIdentifiers || []
    });
    const validated = validateAndFallback(querySpec, querySpec.intent);
    logger.info('🔍 After validateAndFallback - validated.exactIdentifiers:', {
      hasExactIdentifiers: !!validated.exactIdentifiers,
      isArray: Array.isArray(validated.exactIdentifiers),
      length: validated.exactIdentifiers?.length || 0,
      values: validated.exactIdentifiers || []
    });

    // Log detailed QuerySpec for debugging deterministic mode
    if (validated.retrievalCharacteristics?.useDeterministicMode || validated.intent === 'LISTING_REPORT') {
      logger.info('📋 QuerySpec for DETERMINISTIC MODE:', {
        intent: validated.intent,
        queryText: validated.query_text?.substring(0, 200),
        parties: validated.parties || [],
        exactIdentifiers: validated.exactIdentifiers || [],
        docTypes: validated.filters?.doc_types || [],
        dateRange: validated.date_range || null,
        requiresExhaustive: validated.retrievalCharacteristics?.requiresExhaustiveRetrieval,
        needsStructured: validated.retrievalCharacteristics?.needsStructuredOutput,
        useDeterministicMode: validated.retrievalCharacteristics?.useDeterministicMode,
        hasExactIdentifiers: (validated.exactIdentifiers?.length || 0) > 0
      });
      console.log('📋 QuerySpec for DETERMINISTIC MODE:', JSON.stringify({
        intent: validated.intent,
        queryText: validated.query_text?.substring(0, 200),
        parties: validated.parties || [],
        exactIdentifiers: validated.exactIdentifiers || [],
        docTypes: validated.filters?.doc_types || [],
        dateRange: validated.date_range || null,
        requiresExhaustive: validated.retrievalCharacteristics?.requiresExhaustiveRetrieval,
        needsStructured: validated.retrievalCharacteristics?.needsStructuredOutput,
        useDeterministicMode: validated.retrievalCharacteristics?.useDeterministicMode,
        hasExactIdentifiers: (validated.exactIdentifiers?.length || 0) > 0,
        useShouldClause: validated.retrievalCharacteristics?.useShouldClause,
        minimumShouldMatch: validated.retrievalCharacteristics?.minimumShouldMatch
      }, null, 2));
    }

    logger.info('✅ Query transformation complete (LLM-based):', {
      intent: validated.intent,
      confidence: validated.confidence,
      hasParties: (validated.parties?.length || 0) > 0,
      hasJurisdictions: (validated.jurisdictions?.length || 0) > 0,
      hasCountries: (validated.countries?.length || 0) > 0,
      hasTopics: (validated.topics?.length || 0) > 0,
      hasDocRefs: (validated.doc_refs?.length || 0) > 0,
      hasDateRange: !!validated.date_range,
      hasFilters: !!validated.filters,
      limit: validated.limit,
      hasRetrievalCharacteristics: !!validated.retrievalCharacteristics,
      hasExactIdentifiers: (validated.exactIdentifiers?.length || 0) > 0,
      exactIdentifiersCount: validated.exactIdentifiers?.length || 0,
      retrievalCharacteristics: validated.retrievalCharacteristics ? {
        requiresExhaustiveRetrieval: validated.retrievalCharacteristics.requiresExhaustiveRetrieval,
        needsStructuredOutput: validated.retrievalCharacteristics.needsStructuredOutput,
        maxRetrievalSize: validated.retrievalCharacteristics.maxRetrievalSize,
        useDeterministicMode: validated.retrievalCharacteristics.useDeterministicMode,
        useShouldClause: validated.retrievalCharacteristics.useShouldClause,
        minimumShouldMatch: validated.retrievalCharacteristics.minimumShouldMatch,
      } : null,
    });

    return validated;
  } catch (error: any) {
    logger.error('❌ LLM-based transformation failed, falling back to pattern-based:', error);
    // Fallback to pattern-based transformation
    return await transformQuery(rawQuery, context, false);
  }
}

/**
 * Step 1: Interpret Intent
 * Classify query into one of 6 intents
 * 
 * @deprecated This function uses hardcoded regex patterns and should be replaced with LLM-based intent
 * from unifiedQueryAnalysisService. Currently only used as fallback when useLLM=false (rare).
 * The system should always use LLM-based transformation via unifiedQueryAnalysisService.
 */
function interpretIntent(
  query: string,
  context?: ConversationContext
): QueryIntent {
  const lowerQuery = query.toLowerCase();
  const queryWords = lowerQuery.split(/\s+/);

  // MATTER_SUMMARY - "summarize this case/file" when context/matter is active
  if (
    context?.attachedDocuments &&
    context.attachedDocuments.length > 0
  ) {
    const summaryPatterns = [
      /summarize/i,
      /summary/i,
      /overview/i,
      /what is this/i,
      /tell me about this/i,
      /explain this/i,
    ];
    if (summaryPatterns.some((pattern) => pattern.test(query))) {
      return 'MATTER_SUMMARY';
    }
  }

  // SIMILAR_CASES - "similar cases to this one"
  const similarPatterns = [
    /similar (cases?|matters?|documents?)/i,
    /find (cases?|matters?) (like|similar to|comparable to)/i,
    /(cases?|matters?) (like|similar to|comparable to)/i,
    /show me (similar|comparable|related) (cases?|matters?)/i,
  ];
  if (similarPatterns.some((pattern) => pattern.test(query))) {
    return 'SIMILAR_CASES';
  }

  // SPECIFIC_CASE_LOOKUP - "John's case", "ACME v Smith"
  const caseLookupPatterns = [
    /['"]?([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)['"]?\s+(?:case|matter)/i,
    /([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)\s+v\.?\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)/i,
    /([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)\s+vs\.?\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)/i,
    /case\s+(?:of|about|regarding)\s+['"]?([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)['"]?/i,
  ];
  if (caseLookupPatterns.some((pattern) => pattern.test(query))) {
    return 'SPECIFIC_CASE_LOOKUP';
  }

  // COUNTRY_CASES - "Korean cases on X", "UK cases", "Supreme Court of India"
  const countryPatterns = [
    /(korean|korea|uk|united kingdom|india|indian|us|usa|american|japan|japanese|china|chinese|singapore|australia|canada|german|france|french)\s+(cases?|matters?|law)/i,
    /(cases?|matters?)\s+(in|from|of)\s+(korea|korean|uk|united kingdom|india|indian|us|usa|japan|japanese|china|chinese|singapore|australia|canada|germany|france)/i,
    /(supreme court|high court|district court|federal court|appellate court)\s+(of|in)\s+[a-z]+/i,
  ];
  if (countryPatterns.some((pattern) => pattern.test(query))) {
    return 'COUNTRY_CASES';
  }

  // TOPIC_SEARCH - "cases about non-compete clauses", "IP cases"
  const topicPatterns = [
    /(cases?|matters?|documents?)\s+(about|on|regarding|concerning|related to)/i,
    /(about|on|regarding|concerning|related to)\s+(intellectual property|IP|patent|trademark|copyright|employment|labor|non-compete|data protection|privacy|GDPR|contract|agreement|arbitration|litigation|dispute resolution|corporate|merger|acquisition|tax|regulatory|compliance|securities|real estate|property)/i,
    /(intellectual property|IP|patent|trademark|copyright|employment|labor|non-compete|data protection|privacy|GDPR|contract|agreement|arbitration|litigation|dispute resolution|corporate|merger|acquisition|tax|regulatory|compliance|securities|real estate|property)\s+(cases?|matters?|documents?|law)/i,
  ];
  if (topicPatterns.some((pattern) => pattern.test(query))) {
    return 'TOPIC_SEARCH';
  }

  // Default fallback
  return 'GENERAL_QA';
}

/**
 * Step 2: Extract Entities
 * Extract parties, case names, jurisdictions, topics, and doc references
 */
function extractEntities(
  query: string,
  context?: ConversationContext,
  intent?: QueryIntent
): Partial<QuerySpec> {
  const entities: Partial<QuerySpec> = {};

  // Extract parties (around "v", "vs", "case")
  const parties: string[] = [];
  
  // Pattern: "Party1 v Party2" or "Party1 vs Party2"
  const vsPattern = /([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)\s+v\.?\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)/gi;
  let match;
  while ((match = vsPattern.exec(query)) !== null) {
    parties.push(match[1].trim(), match[2].trim());
  }

  // Pattern: "Party1 vs Party2"
  const vsPattern2 = /([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)\s+vs\.?\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)/gi;
  while ((match = vsPattern2.exec(query)) !== null) {
    parties.push(match[1].trim(), match[2].trim());
  }

  // Pattern: "John's case" or "case of John"
  const possessivePattern = /([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)['"]?s\s+(?:case|matter)/gi;
  while ((match = possessivePattern.exec(query)) !== null) {
    parties.push(match[1].trim());
  }

  // Pattern: "case of X" or "case about X"
  const caseOfPattern = /case\s+(?:of|about|regarding)\s+['"]?([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)['"]?/gi;
  while ((match = caseOfPattern.exec(query)) !== null) {
    parties.push(match[1].trim());
  }

  if (parties.length > 0) {
    entities.parties = [...new Set(parties)]; // Remove duplicates
  }

  // Extract case names (explicit mentions)
  const caseNames: string[] = [];
  const caseNamePatterns = [
    /case\s+(?:name|title):?\s*['"]?([A-Z][^'"]+)['"]?/i,
    /['"]([A-Z][^'"]+)\s+v\.?\s+[A-Z][^'"]+['"]/i,
  ];
  for (const pattern of caseNamePatterns) {
    while ((match = pattern.exec(query)) !== null) {
      caseNames.push(match[1].trim());
    }
  }
  if (caseNames.length > 0) {
    entities.case_names = [...new Set(caseNames)];
  }

  // Extract jurisdictions/countries
  const jurisdictions: string[] = [];
  const lowerQuery = query.toLowerCase();
  
  for (const keyword of JURISDICTION_KEYWORDS) {
    const regex = new RegExp(`\\b${keyword}\\b`, 'i');
    if (regex.test(query)) {
      jurisdictions.push(keyword);
    }
  }

  // Also look for court names
  const courtPatterns = [
    /(supreme court|high court|district court|federal court|appellate court|court of appeals)\s+(of|in)\s+([a-z]+)/gi,
  ];
  for (const pattern of courtPatterns) {
    while ((match = pattern.exec(query)) !== null) {
      jurisdictions.push(match[1].trim() + ' ' + match[3].trim());
    }
  }

  if (jurisdictions.length > 0) {
    entities.jurisdictions = [...new Set(jurisdictions)];
  }

  // Extract topics from controlled list
  const topics: string[] = [];
  for (const topic of LEGAL_TOPICS) {
    const regex = new RegExp(`\\b${topic.replace(/\s+/g, '\\s+')}\\b`, 'i');
    if (regex.test(lowerQuery)) {
      topics.push(topic);
    }
  }

  // Also check for abbreviations
  if (/\bIP\b/i.test(query) && !topics.includes('intellectual property')) {
    topics.push('intellectual property');
  }
  if (/\bGDPR\b/i.test(query) && !topics.includes('data protection')) {
    topics.push('data protection');
  }

  if (topics.length > 0) {
    entities.topics = [...new Set(topics)];
  }

  // Extract doc references from context
  const docRefs: string[] = [];
  if (context?.attachedDocuments) {
    for (const doc of context.attachedDocuments) {
      docRefs.push(doc.docId);
    }
  }
  if (context?.activeDocuments) {
    for (const doc of context.activeDocuments) {
      if (!docRefs.includes(doc.docId)) {
        docRefs.push(doc.docId);
      }
    }
  }

  // Also check if query mentions specific document IDs
  const docIdPattern = /(?:doc|document)[\s_-]*(?:id|#)?[\s_-]*([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})/gi;
  while ((match = docIdPattern.exec(query)) !== null) {
    if (!docRefs.includes(match[1])) {
      docRefs.push(match[1]);
    }
  }

  if (docRefs.length > 0) {
    entities.doc_refs = docRefs;
  }

  return entities;
}

/**
 * Step 3: Normalize
 * Clean and standardize extracted data
 */
function normalize(
  rawQuery: string,
  entities: Partial<QuerySpec>,
  intent: QueryIntent
): Partial<QuerySpec> {
  const normalized: Partial<QuerySpec> = {
    intent,
    query_text: rawQuery, // Keep original user text as-is
  };

  // Normalize parties - capitalize properly
  if (entities.parties) {
    normalized.parties = entities.parties.map((party) =>
      party
        .split(/\s+/)
        .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
        .join(' ')
    );
  }

  // Normalize jurisdictions - uppercase for codes (IN, KR, US)
  if (entities.jurisdictions) {
    normalized.jurisdictions = entities.jurisdictions.map((j) => j.toUpperCase());
  }

  // Normalize countries - capitalize properly
  if (entities.countries) {
    normalized.countries = entities.countries.map((c) =>
      c.split(/\s+/)
        .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
        .join(' ')
    );
  }

  // Normalize topics - lowercase for consistency
  if (entities.topics) {
    normalized.topics = entities.topics.map((t) => t.toLowerCase());
  }

  // Copy other fields as-is
  if (entities.doc_refs) {
    normalized.doc_refs = entities.doc_refs;
  }
  if (entities.date_range) {
    normalized.date_range = entities.date_range;
  }
  if (entities.filters) {
    normalized.filters = entities.filters;
  }
  if (entities.similar_to_doc_id !== undefined) {
    normalized.similar_to_doc_id = entities.similar_to_doc_id;
  }
  if (entities.limit) {
    normalized.limit = entities.limit;
  } else {
    normalized.limit = 30; // Default limit
  }
  if (entities.notes) {
    normalized.notes = entities.notes;
  }

  return normalized;
}

/**
 * Step 4: Validate & Fallback
 * Apply guardrails and confidence scoring
 */
function validateAndFallback(
  normalized: Partial<QuerySpec>,
  intent: QueryIntent
): QuerySpec {
  const hasParties = (normalized.parties?.length || 0) > 0;
  const hasJurisdictions = (normalized.jurisdictions?.length || 0) > 0;
  const hasCountries = (normalized.countries?.length || 0) > 0;
  const hasTopics = (normalized.topics?.length || 0) > 0;
  const hasDocRefs = (normalized.doc_refs?.length || 0) > 0;
  const hasDateRange = !!normalized.date_range;
  const hasFilters = !!normalized.filters;
  const hasAnyEntity = hasParties || hasJurisdictions || hasCountries || hasTopics || hasDocRefs || hasDateRange || hasFilters;

  // Validation: If no entities found and intent ≠ GENERAL_QA → downgrade to GENERAL_QA
  if (!hasAnyEntity && intent !== 'GENERAL_QA') {
    logger.info('⚠️ No entities found, downgrading to GENERAL_QA');
    return {
      intent: 'GENERAL_QA',
      query_text: normalized.query_text || '',
      limit: normalized.limit || 30,
      confidence: 0.3, // Low confidence due to fallback
    };
  }

  // Calculate confidence score
  let confidence = 0.5; // Base confidence

  // Increase confidence based on filled fields
  if (hasParties) confidence += 0.15;
  if (hasJurisdictions) confidence += 0.1;
  if (hasCountries) confidence += 0.1;
  if (hasTopics) confidence += 0.1;
  if (hasDocRefs) confidence += 0.1;
  if (hasDateRange) confidence += 0.05;
  if (hasFilters) confidence += 0.05;

  // Increase confidence for specific intents with matching entities
  if (intent === 'SPECIFIC_CASE_LOOKUP' && hasParties) {
    confidence += 0.1;
  }
  if (intent === 'COUNTRY_CASES' && hasJurisdictions) {
    confidence += 0.1;
  }
  if (intent === 'TOPIC_SEARCH' && hasTopics) {
    confidence += 0.1;
  }
  if (intent === 'MATTER_SUMMARY' && hasDocRefs) {
    confidence += 0.15;
  }
  if (intent === 'SIMILAR_CASES' && hasDocRefs) {
    confidence += 0.15;
  }

  // Cap confidence at 1.0
  confidence = Math.min(1.0, confidence);

  // If confidence is very low, simplify QuerySpec
  if (confidence < 0.4) {
    logger.info('⚠️ Low confidence, simplifying QuerySpec');
    return {
      intent: 'GENERAL_QA',
      query_text: normalized.query_text || '',
      limit: normalized.limit || 30,
      confidence,
    };
  }

  // Build final QuerySpec
  const querySpec: QuerySpec = {
    intent: normalized.intent || 'GENERAL_QA',
    query_text: normalized.query_text || '',
    limit: normalized.limit || 30,
    confidence,
  };

  if (normalized.parties && normalized.parties.length > 0) {
    querySpec.parties = normalized.parties;
  }
  if (normalized.case_names && normalized.case_names.length > 0) {
    querySpec.case_names = normalized.case_names;
  }
  if (normalized.jurisdictions && normalized.jurisdictions.length > 0) {
    querySpec.jurisdictions = normalized.jurisdictions;
  }
  if (normalized.topics && normalized.topics.length > 0) {
    querySpec.topics = normalized.topics;
  }
  if (normalized.doc_refs && normalized.doc_refs.length > 0) {
    querySpec.doc_refs = normalized.doc_refs;
  }
  if (normalized.countries && normalized.countries.length > 0) {
    querySpec.countries = normalized.countries;
  }
  if (normalized.date_range) {
    querySpec.date_range = normalized.date_range;
  }
  if (normalized.filters) {
    querySpec.filters = normalized.filters;
  }
  if (normalized.similar_to_doc_id !== undefined) {
    querySpec.similar_to_doc_id = normalized.similar_to_doc_id;
  }
  // CRITICAL: Preserve exactIdentifiers (they're extracted deterministically)
  logger.debug('🔍 validateAndFallback - checking exactIdentifiers:', {
    hasExactIdentifiers: !!normalized.exactIdentifiers,
    isArray: Array.isArray(normalized.exactIdentifiers),
    length: normalized.exactIdentifiers?.length || 0,
    values: normalized.exactIdentifiers || []
  });
  
  if (normalized.exactIdentifiers && Array.isArray(normalized.exactIdentifiers)) {
    if (normalized.exactIdentifiers.length > 0) {
      querySpec.exactIdentifiers = normalized.exactIdentifiers;
      logger.info('✅ Preserved exactIdentifiers in validateAndFallback:', {
        count: normalized.exactIdentifiers.length,
        codes: normalized.exactIdentifiers.join(', ')
      });
    } else {
      // Even if empty, preserve the array to maintain structure
      querySpec.exactIdentifiers = [];
      logger.debug('⚠️ exactIdentifiers array was empty, preserving empty array');
    }
  } else {
    logger.warn('⚠️ exactIdentifiers was not an array or was missing in validateAndFallback');
  }
  // CRITICAL: Preserve retrievalCharacteristics
  if (normalized.retrievalCharacteristics) {
    querySpec.retrievalCharacteristics = normalized.retrievalCharacteristics;
  }
  if (normalized.notes) {
    querySpec.notes = normalized.notes;
  }

  return querySpec;
}

/**
 * Log query transformation for analysis
 */
export function logQueryTransformation(
  log: QueryTransformationLog
): void {
  // Determinism & Debuggability: Always log user_query, QuerySpec, and top retrieved docs
  logger.info('📊 Query Transformation Log (for debugging):', {
    timestamp: log.timestamp.toISOString(),
    // 5.1: Always log user_query
    user_query: log.raw_query,
    // 5.1: Always log QuerySpec
    query_spec: {
      intent: log.query_spec.intent,
      confidence: log.query_spec.confidence,
      query_text: log.query_spec.query_text,
      parties: log.query_spec.parties,
      case_names: log.query_spec.case_names,
      jurisdictions: log.query_spec.jurisdictions,
      countries: log.query_spec.countries,
      topics: log.query_spec.topics,
      doc_refs: log.query_spec.doc_refs,
      date_range: log.query_spec.date_range,
      filters: log.query_spec.filters,
      similar_to_doc_id: log.query_spec.similar_to_doc_id,
      limit: log.query_spec.limit,
      notes: log.query_spec.notes,
    },
    // 5.1: Always log top retrieved docs
    top_retrieved_docs: log.retrieval_outcome ? {
      results_count: log.retrieval_outcome.results_count,
      top_score: log.retrieval_outcome.top_score,
      top_doc_ids: log.retrieval_outcome.top_doc_ids || [],
      top_doc_names: log.retrieval_outcome.top_doc_names || [],
    } : null,
    // Context for multi-turn awareness debugging
    conversation_context: {
      recent_messages_count: log.conversation_context.recentMessages?.length || 0,
      attached_docs_count: log.conversation_context.attachedDocuments?.length || 0,
    },
  });

  // TODO: Store logs in database or file system for analysis
  // This could be implemented as a database table or log file
}

