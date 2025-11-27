/**
 * Stop Words Filter
 * Removes common words that don't add semantic value to search queries
 */

// Common stop words that appear frequently and don't help with search
const STOP_WORDS = new Set([
  // Common verbs
  'find', 'finds', 'finding', 'found',
  'show', 'shows', 'showing', 'shown',
  'get', 'gets', 'getting', 'got',
  'search', 'searches', 'searching', 'searched',
  'look', 'looks', 'looking', 'looked',
  'see', 'sees', 'seeing', 'saw', 'seen',
  'display', 'displays', 'displaying', 'displayed',
  'list', 'lists', 'listing', 'listed',
  
  // Document-related (very common)
  'document', 'documents',
  'doc', 'docs',
  'file', 'files',
  'page', 'pages',
  
  // Common articles and prepositions
  'the', 'a', 'an',
  'of', 'in', 'on', 'at', 'by', 'for', 'with', 'from',
  'to', 'into', 'onto', 'upon',
  
  // Common question words
  'what', 'which', 'who', 'where', 'when', 'why', 'how',
  
  // Common connectors
  'that', 'this', 'these', 'those',
  'and', 'or', 'but',
  'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'have', 'has', 'had', 'having',
  'do', 'does', 'did', 'doing', 'done',
  'can', 'could', 'should', 'would', 'may', 'might',
  'will', 'shall',
  
  // Common phrases
  'any', 'all', 'some', 'many', 'most', 'few',
  'about', 'regarding', 'concerning', 'related',
  'mention', 'mentions', 'mentioning', 'mentioned',
  'involve', 'involves', 'involving', 'involved',
  'include', 'includes', 'including', 'included',
  'contain', 'contains', 'containing', 'contained',
  
  // Common qualifiers
  'very', 'really', 'quite', 'rather', 'pretty',
  'more', 'most', 'less', 'least',
  
  // Common pronouns
  'i', 'you', 'he', 'she', 'it', 'we', 'they',
  'me', 'him', 'her', 'us', 'them',
  'my', 'your', 'his', 'her', 'its', 'our', 'their',
  'mine', 'yours', 'hers', 'ours', 'theirs',
  
  // Common adverbs
  'here', 'there', 'where', 'when', 'why', 'how',
  'now', 'then', 'today', 'yesterday', 'tomorrow',
  'always', 'never', 'often', 'sometimes', 'usually',
  
  // Common conjunctions
  'if', 'unless', 'while', 'until', 'since', 'because',
  'although', 'though', 'even', 'however', 'therefore',
  
  // Common determiners
  'this', 'that', 'these', 'those',
  'each', 'every', 'either', 'neither',
  'another', 'other', 'others',
  
  // Common auxiliary verbs
  'am', 'is', 'are', 'was', 'were',
  'be', 'been', 'being',
  'have', 'has', 'had', 'having',
  'do', 'does', 'did', 'doing', 'done',
  'will', 'would', 'shall', 'should',
  'can', 'could', 'may', 'might', 'must',
  
  // Common interjections
  'yes', 'no', 'ok', 'okay', 'sure', 'maybe',
  
  // Common legal/document context words (but keep if they're the main topic)
  'case', 'cases', // Keep this - it's important for legal context
  'law', 'laws', // Keep this - it's important
  'legal', // Keep this - it's important
  
  // Numbers (common but might be important, so we'll be careful)
  // We'll keep numbers as they might be dates, case numbers, etc.
]);

/**
 * Filter stop words from a query string
 * @param query - The query string to filter
 * @returns The filtered query with stop words removed
 */
export function filterStopWords(query: string): string {
  if (!query || typeof query !== 'string') {
    return query;
  }

  // Split into words, preserving punctuation handling
  const words = query
    .toLowerCase()
    .split(/\s+/)
    .map(word => word.trim())
    .filter(word => word.length > 0);

  // Filter out stop words
  const filteredWords = words.filter(word => {
    // Remove punctuation for comparison
    const cleanWord = word.replace(/[.,!?;:()\[\]{}'"]/g, '');
    
    // Keep the word if:
    // 1. It's not a stop word
    // 2. It contains numbers (might be important)
    // 3. It's a single character (might be an abbreviation)
    if (STOP_WORDS.has(cleanWord)) {
      return false;
    }
    
    // Keep words with numbers (dates, case numbers, etc.)
    if (/\d/.test(word)) {
      return true;
    }
    
    // Keep single characters (might be abbreviations like "v" in "ACME v Smith")
    if (word.length === 1) {
      return true;
    }
    
    return true;
  });

  // Rejoin words
  const filteredQuery = filteredWords.join(' ').trim();
  
  // If filtering removed everything, return original query (better than empty)
  if (filteredQuery.length === 0) {
    return query;
  }

  return filteredQuery;
}

/**
 * Check if a word is a stop word
 */
export function isStopWord(word: string): boolean {
  if (!word || typeof word !== 'string') {
    return false;
  }
  const cleanWord = word.toLowerCase().replace(/[.,!?;:()\[\]{}'"]/g, '');
  return STOP_WORDS.has(cleanWord);
}

