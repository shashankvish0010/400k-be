/**
 * Entity Extraction Service
 * 
 * Extracts legal entities from document chunks during ingestion:
 * - Judiciary/Court names
 * - Party names (plaintiff, defendant, petitioner, respondent)
 * - Dates (filing date, judgment date, etc.)
 * - Jurisdictions
 * - Case names
 * - Legal topics
 */

import aiService from './aiService';

export interface ExtractedEntities {
  judiciary?: string[];        // Court names, judge names
  parties?: string[];          // Party names (plaintiff, defendant, etc.)
  dates?: string[];            // Important dates mentioned
  jurisdictions?: string[];    // Jurisdictions/countries
  case_names?: string[];       // Case name references
  topics?: string[];           // Legal topics
  case_numbers?: string[];     // Case/docket numbers
  language?: string[];         // Detected languages (ISO 639-1 codes: en, ko, hi, etc.)
}

/**
 * Extract entities from text using GPT-4
 * Uses a fast, focused extraction prompt
 */
export async function extractEntitiesFromText(text: string): Promise<ExtractedEntities> {
  // For very short text, skip extraction
  if (!text || text.trim().length < 100) {
    return {};
  }

  // Truncate very long text to first 3000 chars for efficiency
  const textToAnalyze = text.length > 3000 ? text.substring(0, 3000) + '...' : text;

  const systemPrompt = `You are a legal document entity extractor. Extract entities from the given text.

Extract:
1. judiciary: Court names (e.g., "Supreme Court of India", "High Court of Delhi") or judge names
2. parties: Party names (plaintiff, defendant, petitioner, respondent, appellant, etc.)
3. dates: Important dates mentioned (format as YYYY-MM-DD when possible)
4. jurisdictions: Jurisdictions/countries mentioned (use ISO codes: IN, US, UK, etc.)
5. case_names: Full case name references (e.g., "John Doe v. State of California")
6. topics: Legal topics/subjects (e.g., "contract law", "data privacy", "wrongful termination")
7. case_numbers: Case numbers or docket numbers mentioned
8. language: Primary language(s) of the document (use ISO 639-1 codes: en, ko, hi, es, fr, de, ja, zh, etc.)

Respond ONLY with a JSON object in this format:
{
  "judiciary": ["Supreme Court of India"],
  "parties": ["John Doe", "State of California"],
  "dates": ["2024-03-15"],
  "jurisdictions": ["IN"],
  "case_names": ["John Doe v. State of California"],
  "topics": ["contract law"],
  "case_numbers": ["2024/123"],
  "language": ["en"]
}

If a field has no entities, omit it from the response.
Be concise - extract only clear, unambiguous entities.`;

  const userPrompt = `Extract legal entities from this text:\n\n${textToAnalyze}`;

  try {
    // Add timeout wrapper for entity extraction (30 seconds max)
    const timeoutPromise = new Promise((_, reject) => {
      setTimeout(() => reject(new Error('Entity extraction timeout')), 30000);
    });

    const extractionPromise = aiService.chat([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ], {
      model: 'gpt-4o-mini', // Fast model for entity extraction
      temperature: 0.1,     // Low temperature for consistent extraction
    });

    const response = await Promise.race([extractionPromise, timeoutPromise]) as any;

    // Parse JSON response
    let entities: ExtractedEntities = {};
    try {
      // Extract JSON from response (might have markdown code blocks)
      const jsonMatch = response.text.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        entities = JSON.parse(jsonMatch[0]);
      }
    } catch (parseError) {
      console.warn('⚠️ Failed to parse entity extraction response, using fallback');
      // Fallback to pattern-based extraction
      entities = await extractEntitiesFallback(text);
    }

    // Clean up empty arrays and validate dates
    const { filterValidDates } = await import('../utils/dateValidator');
    const cleaned: ExtractedEntities = {};
    if (entities.judiciary && entities.judiciary.length > 0) cleaned.judiciary = entities.judiciary;
    if (entities.parties && entities.parties.length > 0) cleaned.parties = entities.parties;
    if (entities.dates && entities.dates.length > 0) {
      // Filter out invalid dates (e.g., 2021-02-30)
      const validDates = filterValidDates(entities.dates);
      if (validDates.length > 0) {
        cleaned.dates = validDates;
      }
    }
    if (entities.jurisdictions && entities.jurisdictions.length > 0) cleaned.jurisdictions = entities.jurisdictions;
    if (entities.case_names && entities.case_names.length > 0) cleaned.case_names = entities.case_names;
    if (entities.topics && entities.topics.length > 0) cleaned.topics = entities.topics;
    if (entities.case_numbers && entities.case_numbers.length > 0) cleaned.case_numbers = entities.case_numbers;
    if (entities.language && entities.language.length > 0) cleaned.language = entities.language;

    return cleaned;
  } catch (error: any) {
    // Check if it's a timeout or network error
    const isTimeout = error?.message?.includes('timeout') || 
                     error?.code === 'UND_ERR_HEADERS_TIMEOUT' ||
                     error?.cause?.code === 'UND_ERR_HEADERS_TIMEOUT';
    
    if (isTimeout) {
      console.warn('⚠️ Entity extraction timed out, using fallback pattern-based extraction');
    } else {
      console.warn('⚠️ Entity extraction failed, using fallback:', error?.message || error);
    }
    // Fallback to pattern-based extraction (non-blocking)
    return await extractEntitiesFallback(text);
  }
}

/**
 * Fallback pattern-based entity extraction
 * Used when LLM extraction fails
 */
async function extractEntitiesFallback(text: string): Promise<ExtractedEntities> {
  const entities: ExtractedEntities = {};

  // Extract court names
  const courtPatterns = [
    /(?:Supreme Court|High Court|District Court|Federal Court|Appellate Court|Court of Appeals|Magistrate Court)(?:\s+of\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)?/gi,
  ];
  const judiciary: string[] = [];
  for (const pattern of courtPatterns) {
    const matches = text.match(pattern);
    if (matches) {
      judiciary.push(...matches.map(m => m.trim()));
    }
  }
  if (judiciary.length > 0) {
    entities.judiciary = [...new Set(judiciary)]; // Remove duplicates
  }

  // Extract party names (around v, vs, versus)
  const partyPatterns = [
    /([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)\s+v\.?\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)/gi,
    /([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)\s+vs\.?\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)/gi,
    /([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)\s+versus\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)/gi,
  ];
  const parties: string[] = [];
  for (const pattern of partyPatterns) {
    let match;
    while ((match = pattern.exec(text)) !== null) {
      parties.push(match[1].trim(), match[2].trim());
    }
  }
  if (parties.length > 0) {
    entities.parties = [...new Set(parties)];
  }

  // Extract dates (basic patterns)
  const datePatterns = [
    /\b(\d{4})-(\d{2})-(\d{2})\b/g,                           // YYYY-MM-DD
    /\b(\d{1,2})\s+(January|February|March|April|May|June|July|August|September|October|November|December),?\s+(\d{4})\b/gi, // DD Month YYYY
  ];
  const dates: string[] = [];
  for (const pattern of datePatterns) {
    const matches = text.match(pattern);
    if (matches) {
      dates.push(...matches.map(m => m.trim()));
    }
  }
  if (dates.length > 0) {
    // Filter out invalid dates (e.g., 2021-02-30)
    const { filterValidDates } = await import('../utils/dateValidator');
    const validDates = filterValidDates([...new Set(dates)]);
    if (validDates.length > 0) {
      entities.dates = validDates.slice(0, 5); // Limit to 5 most relevant
    }
  }

  // Extract jurisdictions (country/state mentions)
  const jurisdictionKeywords = [
    'India', 'United States', 'United Kingdom', 'Canada', 'Australia',
    'Singapore', 'Malaysia', 'South Korea', 'Japan', 'China',
    'Germany', 'France', 'Italy', 'Spain'
  ];
  const jurisdictions: string[] = [];
  for (const keyword of jurisdictionKeywords) {
    const regex = new RegExp(`\\b${keyword}\\b`, 'i');
    if (regex.test(text)) {
      jurisdictions.push(keyword);
    }
  }
  if (jurisdictions.length > 0) {
    entities.jurisdictions = jurisdictions;
  }

  // Detect language (basic pattern matching)
  const languagePatterns: { [key: string]: RegExp } = {
    'ko': /[가-힣]/g,  // Korean characters
    'hi': /[अ-ह]/g,  // Hindi Devanagari
    'zh': /[一-龯]/g,  // Chinese characters
    'ja': /[ひらがなカタカナ]/g,  // Japanese hiragana/katakana
    'ar': /[ا-ي]/g,  // Arabic
    'th': /[ก-๙]/g,  // Thai
    'ru': /[а-яё]/gi,  // Russian Cyrillic
    'es': /\b(?:el|la|de|que|y|a|en|un|ser|se|no|haber|por|con|su|para|como|estar|tener|le|lo|todo|pero|más|hacer|o|poder|decir|este|ir|otro|ese|la|si|me|ya|ver|porque|dar|cuando|él|muy|sin|vez|mucho|saber|qué|sobre|mi|alguno|mismo|yo|también|hasta|año|dos|querer|entre|así|primero|desde|grande|eso|ni|nos|llegar|pasar|tiempo|ella|ser|menos|hacer|toda|después|vida|quedar|siempre|mejor|nuevo|seguir|parte|tomar|persona|mientras|aunque|menos|año|mismo|decir|tres|mundo|cada|poder|problema|durante|nunca|poder|caso|trabajo|último|poder|aunque|mientras|casa|nuevo|año|mismo|decir|tres|mundo|poder|problema|durante|nunca|poder|caso|trabajo|último|poder|aunque|mientras|año|mismo|decir|tres|mundo|poder|problema|durante|nunca|poder|caso|trabajo|último)\b/gi,
    'fr': /\b(?:le|de|et|à|un|il|être|et|en|avoir|que|pour|dans|ce|son|une|sur|avec|ne|se|pas|tout|plus|par|grand|en|une|comme|être|ou|si|leur|y|faire|se|même|autre|nouveau|après|tous|bien|où|très|encore|temps|sans|autre|regarder|comme|avant|grand|même|où|très|encore|temps|sans|autre|regarder|comme|avant|grand|même|où|très|encore|temps|sans|autre|regarder|comme|avant|grand|même)\b/gi,
    'de': /\b(?:der|die|und|in|den|von|zu|das|mit|sich|des|auf|für|ist|im|dem|nicht|ein|eine|als|auch|es|an|werden|aus|er|hat|dass|sie|nach|wird|bei|einer|um|am|sind|noch|wie|einem|über|einen|so|zum|war|haben|nur|oder|aber|vor|zur|zur|bis|mehr|durch|man|sein|wurde|sei|in|den|von|zu|das|mit|sich|des|auf|für|ist|im|dem|nicht|ein|eine|als|auch|es|an|werden|aus|er|hat|dass|sie|nach|wird|bei|einer|um|am|sind|noch|wie|einem|über|einen|so|zum|war|haben|nur|oder|aber|vor|zur|zur|bis|mehr|durch|man|sein|wurde|sei)\b/gi,
    'pt': /\b(?:o|de|e|do|da|em|um|para|é|com|não|uma|os|no|se|na|por|mais|as|dos|como|mas|foi|ao|ele|das|tem|à|seu|sua|ou|ser|quando|muito|há|nos|já|está|eu|também|só|pelo|pela|até|isso|ela|entre|era|depois|sem|mesmo|aos|ter|seus|suas|numa|pelos|pelas|daquele|daquela|daqueles|daquelas|deste|desta|destes|destas|neste|nesta|nestes|nestas|naquele|naquela|naqueles|naquelas|porque|quando|onde|como|qual|quais|quem|que|se|não|sim|não|já|ainda|sempre|nunca|também|só|apenas|até|mesmo|ainda|já|sempre|nunca|também|só|apenas|até|mesmo|ainda|já|sempre|nunca|também|só|apenas|até|mesmo)\b/gi,
  };

  const detectedLanguages: string[] = [];
  for (const [lang, pattern] of Object.entries(languagePatterns)) {
    if (pattern.test(text)) {
      detectedLanguages.push(lang);
    }
  }

  // If no specific language detected, assume English
  if (detectedLanguages.length === 0) {
    detectedLanguages.push('en');
  }

  if (detectedLanguages.length > 0) {
    entities.language = [...new Set(detectedLanguages)];
  }

  // Extract case numbers
  const caseNumberPatterns = [
    /\b(?:Case|Docket|Civil|Criminal)\s+(?:No\.?|Number)?\s*:?\s*([A-Z0-9\-\/]+)\b/gi,
    /\b([A-Z]{2,}\s*\d{4}\s*\/\s*\d+)\b/g, // Pattern like "CRL 2024/123"
  ];
  const caseNumbers: string[] = [];
  for (const pattern of caseNumberPatterns) {
    let match;
    while ((match = pattern.exec(text)) !== null) {
      caseNumbers.push(match[1].trim());
    }
  }
  if (caseNumbers.length > 0) {
    entities.case_numbers = [...new Set(caseNumbers)].slice(0, 3);
  }

  return entities;
}

/**
 * Batch extract entities from multiple texts
 * More efficient than calling extractEntitiesFromText multiple times
 */
export async function batchExtractEntities(texts: string[]): Promise<ExtractedEntities[]> {
  // For small batches, extract individually
  if (texts.length <= 3) {
    return Promise.all(texts.map(extractEntitiesFromText));
  }

  // For larger batches, use parallel processing with concurrency limit
  const results: ExtractedEntities[] = [];
  const batchSize = 5; // Process 5 at a time

  for (let i = 0; i < texts.length; i += batchSize) {
    const batch = texts.slice(i, i + batchSize);
    const batchResults = await Promise.all(batch.map(extractEntitiesFromText));
    results.push(...batchResults);

    // Small delay to avoid overwhelming the API
    if (i + batchSize < texts.length) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }

  return results;
}

