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

  if (useLLM) {
    // Two-step process: Extract identifiers first, then build QuerySpec
    logger.info('🔄 Step 1: Extracting identifiers from query...');
    const exactCodes = await extractIdentifiers(rawQuery);
    
    logger.info('🔄 Step 2: Building QuerySpec with extracted codes...');
    return await buildQuerySpecWithCodes(rawQuery, exactCodes, context);
  } else {
    // Fallback to pattern-based transformation
    const intent = interpretIntent(rawQuery, context);
    const entities = extractEntities(rawQuery, context, intent);
    const normalized = normalize(rawQuery, entities, intent);
    const validated = validateAndFallback(normalized, intent);
    
    logger.info('✅ Query transformation complete (pattern-based):', {
      intent: validated.intent,
      confidence: validated.confidence,
    });
    
    return validated;
  }
}

/**
 * Step 1: Dedicated identifier extraction
 * Simple LLM call that ONLY extracts exact codes/IDs from the query
 */
async function extractIdentifiers(rawQuery: string): Promise<string[]> {
  const service = await getAIService();
  const extractorPrompt = `You are an identifier extractor.

Your ONLY job is to find any distinct codes in the user query that look like unique identifiers,
such as invoice numbers, purchase order numbers, case numbers, or technical part specifications.

Rules:
- A "code" is usually a short token or phrase that contains BOTH letters and digits
  (e.g., SEA201113A, H2022040003, MS16995-10B, 2:19-cv-00321).
- Only include codes that appear EXACTLY in the user query.
- Do NOT change their casing, hyphens, or characters.
- If there are no such codes, return an empty array.

Return JSON ONLY, with this shape:
{ "exactCodes": string[] }

Now process the following user query:

"${rawQuery}"`;

  try {
    const response = await service.chat([
      { role: 'system', content: 'You are a precise identifier extractor. Return only valid JSON.' },
      { role: 'user', content: extractorPrompt }
    ], {
      model: getDefaultModel(),
      temperature: 0, // Deterministic extraction
    });

    // Parse JSON response
    const jsonMatch = response.text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      logger.warn('⚠️ No JSON found in identifier extraction response');
      return [];
    }

    const result = JSON.parse(jsonMatch[0]);
    let exactCodes = Array.isArray(result.exactCodes) ? result.exactCodes : [];

    // Hardening: filter out any codes that don't actually appear in the query
    exactCodes = exactCodes.filter((code: string) => {
      const codeInQuery = rawQuery.includes(code);
      if (!codeInQuery) {
        logger.warn(`⚠️ Filtered out hallucinated code: "${code}" (not in query)`);
      }
      return codeInQuery;
    });

    logger.info('✅ Identifier extraction complete:', {
      codesFound: exactCodes.length,
      codes: exactCodes
    });

    return exactCodes;
  } catch (error) {
    logger.error('❌ Identifier extraction failed:', error);
    return [];
  }
}

/**
 * Step 2: Build QuerySpec with forced exactCodes
 * This call focuses on taskType, retrieval characteristics, and MUST use the provided exactCodes
 */
async function buildQuerySpecWithCodes(
  rawQuery: string,
  exactCodes: string[],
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

We have ALREADY extracted these exact codes from the query:
${JSON.stringify(exactCodes, null, 2)}

You MUST:
- Respect the provided exactCodes as-is.
- Do NOT invent new codes.
- Do NOT change or drop any of the codes.
- Set exactIdentifiers to exactly: ${JSON.stringify(exactCodes)}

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
    const querySpec: QuerySpec = {
      intent: llmResult.intent || 'GENERAL_QA',
      query_text: llmResult.query_text || rawQuery, // Keep original user text
      confidence: Math.max(0, Math.min(1, llmResult.confidence || 0.7)),
    };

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

    // FORCE exactIdentifiers from Step 1 (don't trust LLM to preserve them)
    querySpec.exactIdentifiers = exactCodes;
    logger.info('✅ Forced exactIdentifiers from Step 1:', {
      identifiers: exactCodes,
      count: exactCodes.length
    });
    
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
      querySpec.retrievalCharacteristics = characteristics;
    }

    // Validate and apply fallback if needed
    const validated = validateAndFallback(querySpec, querySpec.intent);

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

