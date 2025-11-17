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
  console.log('🔄 Starting query transformation:', {
    rawQuery: rawQuery.substring(0, 100) + (rawQuery.length > 100 ? '...' : ''),
    hasContext: !!context,
    contextMessages: context?.recentMessages?.length || 0,
    contextDocs: context?.attachedDocuments?.length || 0,
    useLLM,
  });

  if (useLLM) {
    // Use GPT-5 for transformation
    return await transformQueryWithLLM(rawQuery, context);
  } else {
    // Fallback to pattern-based transformation
    const intent = interpretIntent(rawQuery, context);
    const entities = extractEntities(rawQuery, context, intent);
    const normalized = normalize(rawQuery, entities, intent);
    const validated = validateAndFallback(normalized, intent);
    
    console.log('✅ Query transformation complete (pattern-based):', {
      intent: validated.intent,
      confidence: validated.confidence,
    });
    
    return validated;
  }
}

/**
 * Transform query using GPT-5
 */
async function transformQueryWithLLM(
  rawQuery: string,
  context?: ConversationContext
): Promise<QuerySpec> {
  const service = await getAIService();
  
  // Build context string - Multi-turn awareness: last 1-3 user+assistant messages
  let contextString = '';
  if (context?.recentMessages && context.recentMessages.length > 0) {
    // Get last 1-3 messages (prefer pairs: user + assistant)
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

  const systemPrompt = `You are a legal query transformation assistant. Your task is to analyze a user's query and extract structured information.

IMPORTANT: You are ONLY responsible for extracting "what to look for" from the query. 
Access control, tenant filtering, and user permissions are handled downstream - DO NOT include them in your response.

Available intents (keep it simple - 6 intents only):
1. SPECIFIC_CASE_LOOKUP - User is asking about a specific case (e.g., "John's case", "ACME v Smith")
2. COUNTRY_CASES - User is asking about cases from a specific country/jurisdiction (e.g., "Korean cases on X", "UK cases")
3. TOPIC_SEARCH - User is asking about cases on a specific legal topic (e.g., "cases about non-compete clauses", "IP cases")
4. MATTER_SUMMARY - User wants to summarize a specific case/file (e.g., "summarize this case")
5. SIMILAR_CASES - User wants to find similar cases (e.g., "similar cases to this one")
6. GENERAL_QA - General question/answer (fallback)

Available legal topics (small controlled list): ${LEGAL_TOPICS.join(', ')}

Country codes mapping:
- India → "IN"
- South Korea → "KR"
- United States → "US"
- United Kingdom → "UK"
- Japan → "JP"
- China → "CN"
- Singapore → "SG"
- Australia → "AU"
- Canada → "CA"
- Germany → "DE"
- France → "FR"

Document types: case_law, order, pleading, contract, agreement, judgment, opinion

Respond with a JSON object in this exact format:
{
  "intent": "SPECIFIC_CASE_LOOKUP" | "COUNTRY_CASES" | "TOPIC_SEARCH" | "MATTER_SUMMARY" | "SIMILAR_CASES" | "GENERAL_QA",
  "query_text": "original user text (keep as-is, do not refine)",
  "parties": ["John Doe"] or null,
  "case_names": ["John Doe v State of X"] or null,
  "jurisdictions": ["IN", "KR"] or null,
  "countries": ["India", "South Korea"] or null,
  "topics": ["data privacy", "wrongful termination"] or null,
  "date_range": {
    "from_year": 2010,
    "to_year": 2025
  } or null,
  "filters": {
    "must_have_full_text": true or false,
    "languages": ["en", "ko"] or null,
    "doc_types": ["case_law", "order"] or null,
    "file_extensions": ["jpg", "png", "pdf"] or null
  } or null,
  "similar_to_doc_id": "DOC_123" or null,
  "limit": 30,
  "confidence": 0.82,
  "notes": "Optional explanation"
}

Extract:
- parties: names around "v", "vs", or "case" (e.g., "ACME v Smith" → ["ACME", "Smith"])
- case_names: if explicitly mentioned (full case name)
- jurisdictions: ISO country codes (e.g., "IN", "KR", "US")
- countries: full country names (e.g., "India", "South Korea")
- topics: legal topics (e.g., "data privacy", "wrongful termination")
- date_range: extract years mentioned (e.g., "cases from 2010 to 2025")
- filters: extract language, doc_type, and file_extensions requirements if mentioned
  * file_extensions: If user asks for "images", "pictures", "photos", "jpg", "png", etc., add ["jpg", "jpeg", "png", "gif", "webp", "tiff", "tif"]
  * If user asks for "pdfs", "documents", "pdf files", add ["pdf"]
  * If user asks for "word docs", "docx", add ["doc", "docx"]
- similar_to_doc_id: for SIMILAR_CASES intent, extract document ID if mentioned
- limit: extract number if user specifies (e.g., "show me 20 cases")
- doc_refs: will be extracted from context separately

Be precise and only extract what is clearly mentioned. If uncertain, use GENERAL_QA intent with lower confidence.`;

  const userPrompt = `Query: "${rawQuery}"${contextString}

Analyze this query and extract the structured information.`;

  try {
    const response = await service.chat([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ], {
      model: 'gpt-5-chat-latest',
      temperature: 0.1, // Low temperature for consistent extraction
    });

    // Parse JSON response
    let llmResult: any;
    try {
      // Extract JSON from response (might have markdown code blocks)
      const jsonMatch = response.text.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        llmResult = JSON.parse(jsonMatch[0]);
        console.log('🔍 LLM Result:', JSON.stringify(llmResult, null, 2));
      } else {
        throw new Error('No JSON found in response');
      }
    } catch (parseError) {
      console.error('❌ Failed to parse LLM response:', parseError);
      console.error('Response text:', response.text);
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
    if (llmResult.date_range && (llmResult.date_range.from_year || llmResult.date_range.to_year)) {
      querySpec.date_range = {
        from_year: llmResult.date_range.from_year,
        to_year: llmResult.date_range.to_year,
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

    // Validate and apply fallback if needed
    const validated = validateAndFallback(querySpec, querySpec.intent);

    console.log('✅ Query transformation complete (LLM-based):', {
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
    });

    return validated;
  } catch (error: any) {
    console.error('❌ LLM-based transformation failed, falling back to pattern-based:', error);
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
    console.log('⚠️ No entities found, downgrading to GENERAL_QA');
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
    console.log('⚠️ Low confidence, simplifying QuerySpec');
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
  console.log('📊 Query Transformation Log (for debugging):', {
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

