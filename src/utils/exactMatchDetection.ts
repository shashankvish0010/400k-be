/**
 * Exact Match Detection Utilities
 * 
 * Detects exact match patterns in queries (invoice numbers, IDs, dates, etc.)
 * to determine if query should use simple search instead of contextual expansion
 */

/**
 * Check if query contains exact match patterns
 */
export function hasExactMatchPattern(query: string): boolean {
  // Invoice numbers: A followed by 10+ digits (e.g., A2021080016)
  if (/A\d{10,}/i.test(query)) return true;

  // Dates: MM/DD/YYYY or DD/MM/YYYY or YYYY-MM-DD
  if (/\d{1,2}\/\d{1,2}\/\d{4}/.test(query)) return true;
  if (/\d{4}-\d{2}-\d{2}/.test(query)) return true;

  // IDs: UUIDs or alphanumeric codes (8+ chars)
  // Require at least one digit or hyphen to avoid matching regular 8-letter english words
  if (/\b(?:[A-Z0-9-]*[0-9-][A-Z0-9-]*){8,}\b|\b[A-Z0-9-]{8,}\b/i.test(query)) {
    // Only return true if it has digits or hyphens or is likely an ID pattern
    const matches = query.match(/\b[A-Z0-9-]{8,}\b/gi);
    if (matches && matches.some(m => /[\d-]/.test(m) || /^[A-Z]{8,}$/.test(m))) {
      // Exclude common words that might be all uppercase from triggering this
      const upperMatches = matches.map(m => m.toUpperCase());
      const isJustCommonWord = upperMatches.every(m => ['OVERVIEW', 'DOCUMENT', 'BACKGROUND'].includes(m));
      if (!isJustCommonWord) return true;
    }
  }

  // Case numbers: Common patterns like "Case No: XXX" or "Docket No: XXX"
  if (/(?:case|docket|reference|ref|id)\s*(?:no|number|#)?\s*:?\s*[A-Z0-9-]{6,}/i.test(query)) return true;

  // PO numbers: PO followed by alphanumeric
  if (/PO\s*(?:no|number|#)?\s*:?\s*[A-Z0-9-]{4,}/i.test(query)) return true;

  return false;
}

/**
 * Extract exact match patterns from query
 */
export function extractExactMatches(query: string): string[] {
  const matches: string[] = [];

  // Invoice numbers
  const invoiceMatches = query.match(/A\d{10,}/gi);
  if (invoiceMatches) matches.push(...invoiceMatches);

  // Dates
  const dateMatches = query.match(/\d{1,2}\/\d{1,2}\/\d{4}|\d{4}-\d{2}-\d{2}/g);
  if (dateMatches) matches.push(...dateMatches);

  // IDs and codes (standalone alphanumeric codes like SEA201113A, MS16995-10B)
  // Pattern: 2+ letters followed by 3+ digits, optionally followed by more alphanumeric/dashes
  // Use non-word-boundary approach for Korean text compatibility (removed \b, added 'i' flag)
  const standaloneCodePattern = /([A-Z]{2,}\d{3,}[A-Z0-9-]*)/gi;
  const standaloneMatches = query.match(standaloneCodePattern);
  if (standaloneMatches) {
    // Filter out common words and keep only codes
    const filtered = standaloneMatches.filter(code => {
      const upper = code.toUpperCase();
      // Common words to exclude (case-insensitive check)
      const exclude = ['ELECTRONICS', 'PURCHASE', 'ORDER', 'INVOICE', 'DOCUMENT', 'NUMBER', 'AMOUNT', 'QUANTITY'];
      const isExcluded = exclude.some(word => upper.includes(word));
      // Must be at least 6 chars and contain both letters and digits
      const hasLetters = /[A-Z]/.test(upper);
      const hasDigits = /\d/.test(upper);
      return !isExcluded && code.length >= 6 && hasLetters && hasDigits;
    });
    matches.push(...filtered);
  }

  // Also catch longer alphanumeric codes (8+ chars) that might be IDs
  const idMatches = query.match(/\b[A-Z0-9-]{8,}\b/gi);
  if (idMatches) {
    // Filter out common words and keep only IDs
    const filtered = idMatches.filter(id => {
      const lowerId = id.toLowerCase();
      // Filter out common stop words
      const stopWords = ['the', 'and', 'or', 'for', 'with', 'from', 'to', 'into', 'this', 'that', 'these', 'those',
        'document', 'documents', 'mention', 'mentions', 'mentioning', 'mentioned',
        'find', 'show', 'get', 'search', 'display', 'list', 'overview', 'background', 'summary'];

      // An ID should realistically contain numbers or hyphens to distinguish it from regular english words
      const hasDigitOrHyphen = /[\d-]/.test(id);

      return !stopWords.includes(lowerId) && id.length >= 8 && hasDigitOrHyphen;
    });
    matches.push(...filtered);
  }

  // Case/Reference numbers
  const caseMatches = query.match(/(?:case|docket|reference|ref|id)\s*(?:no|number|#)?\s*:?\s*([A-Z0-9-]{6,})/gi);
  if (caseMatches) {
    caseMatches.forEach(match => {
      const extracted = match.match(/([A-Z0-9-]{6,})/i);
      if (extracted) matches.push(extracted[1]);
    });
  }

  // PO numbers
  const poMatches = query.match(/PO\s*(?:no|number|#)?\s*:?\s*([A-Z0-9-]{4,})/gi);
  if (poMatches) {
    poMatches.forEach(match => {
      const extracted = match.match(/([A-Z0-9-]{4,})/i);
      if (extracted) matches.push(extracted[1]);
    });
  }

  // Remove duplicates and return
  return Array.from(new Set(matches.map(m => m.toUpperCase())));
}

/**
 * Check if query is primarily an exact match query
 * (i.e., query is mostly exact match patterns)
 * 
 * @param query - The user query string
 * @param querySpec - Optional QuerySpec for additional context
 * @returns true if query is primarily an exact match query
 */
export function isExactMatchQuery(query: string, querySpec?: any): boolean {
  const exactMatches = extractExactMatches(query);
  if (exactMatches.length === 0) return false;

  // If query has exact matches and they make up significant portion of query
  const queryWords = query.split(/\s+/).filter(w => w.length > 2);
  const exactMatchWords = exactMatches.length;

  // If exact matches are 30%+ of meaningful words, treat as exact match query
  const isExactMatch = exactMatchWords >= Math.ceil(queryWords.length * 0.3);

  // Additional check: if querySpec has doc_refs (specific document references), 
  // it's more likely an exact match query
  if (querySpec?.doc_refs && querySpec.doc_refs.length > 0) {
    return true;
  }

  return isExactMatch;
}

/**
 * Build exact match boost clauses for OpenSearch query
 */
export function buildExactMatchBoosts(exactMatches: string[]): any[] {
  if (exactMatches.length === 0) return [];

  const boosts: any[] = [];

  exactMatches.forEach(match => {
    // High boost for exact phrase match
    boosts.push({
      match_phrase: {
        text: {
          query: match,
          boost: 10.0 // Very high boost for exact matches
        }
      }
    });

    // Medium boost for term match (in case of slight variations)
    boosts.push({
      match: {
        text: {
          query: match,
          boost: 5.0,
          operator: 'and' // All terms must match
        }
      }
    });
  });

  return boosts;
}

