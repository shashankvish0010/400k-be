/**
 * Multi-Document Analyzer Service
 * 
 * Analyzes document diversity and selects chunks for comprehensive answers
 * Ensures representation from multiple documents when they provide different information
 */

import { SearchResult } from './searchService';
import { DocumentDiversityAnalysis, AnswerTypeCategory } from '../types/retrievalStrategies';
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
 * Options for diversity analysis
 */
export interface DiversityAnalysisOptions {
  query: string;
  relevanceWeight?: number; // Weight for relevance score (default: 0.7)
  diversityWeight?: number; // Weight for diversity score (default: 0.3)
  minDocumentsForDiversity?: number; // Skip diversity analysis if fewer documents (default: 3)
  maxDocumentsToAnalyze?: number; // Limit documents analyzed for performance (default: 20)
}

/**
 * Analyze document diversity and identify answer types
 */
export async function analyzeDocumentDiversity(
  chunks: SearchResult[],
  options: DiversityAnalysisOptions
): Promise<DocumentDiversityAnalysis[]> {
  const {
    query,
    minDocumentsForDiversity = 3,
    maxDocumentsToAnalyze = 20
  } = options;

  // Group chunks by document
  const docChunks = new Map<string, SearchResult[]>();
  for (const chunk of chunks) {
    const docId = chunk.doc_id || 'unknown';
    if (!docChunks.has(docId)) {
      docChunks.set(docId, []);
    }
    docChunks.get(docId)!.push(chunk);
  }

  const uniqueDocs = Array.from(docChunks.keys());

  // Skip diversity analysis if too few documents
  if (uniqueDocs.length < minDocumentsForDiversity) {
    logger.info('⏭️ Skipping diversity analysis - too few documents:', {
      documentCount: uniqueDocs.length,
      minRequired: minDocumentsForDiversity
    });
    return buildSimpleDiversityAnalysis(chunks, docChunks);
  }

  logger.info('🔍 Analyzing document diversity:', {
    documentCount: uniqueDocs.length,
    totalChunks: chunks.length
  });

  // Limit documents to analyze for performance
  const docsToAnalyze = uniqueDocs.slice(0, maxDocumentsToAnalyze);
  const remainingDocs = uniqueDocs.slice(maxDocumentsToAnalyze);

  // Analyze answer types for each document
  const analysisPromises = docsToAnalyze.map(async (docId) => {
    const docChunkList = docChunks.get(docId) || [];
    const docName = docChunkList[0]?.original_file_name || docId;
    
    // Get representative chunks (top 3 by score)
    const representativeChunks = docChunkList
      .sort((a, b) => (b.score || 0) - (a.score || 0))
      .slice(0, 3);

    // Identify answer types using LLM
    const answerTypes = await identifyAnswerTypes(query, representativeChunks);
    
    // Calculate relevance score (average of top chunk scores)
    const relevanceScore = representativeChunks.length > 0
      ? representativeChunks.reduce((sum, c) => sum + (c.score || 0), 0) / representativeChunks.length
      : 0;

    return {
      doc_id: docId,
      doc_name: docName,
      answerTypes,
      relevanceScore,
      chunkCount: docChunkList.length,
      representativeChunks
    };
  });

  const analyses = await Promise.all(analysisPromises);

  // Calculate diversity scores based on answer type uniqueness
  const answerTypeFrequency = new Map<AnswerTypeCategory, number>();
  analyses.forEach(a => {
    a.answerTypes.forEach(type => {
      answerTypeFrequency.set(type, (answerTypeFrequency.get(type) || 0) + 1);
    });
  });

  // Check if we have multiple answer types across documents
  const hasMultipleAnswerTypes = answerTypeFrequency.size > 1;
  const uniqueAnswerTypes = Array.from(answerTypeFrequency.keys());
  
  logger.debug('📊 Answer type frequency analysis:', {
    uniqueAnswerTypes: uniqueAnswerTypes.length,
    answerTypes: uniqueAnswerTypes,
    frequency: Object.fromEntries(answerTypeFrequency),
    hasMultipleAnswerTypes
  });

  // Adjust weights when multiple answer types are detected
  const { relevanceWeight: baseRelevanceWeight = 0.7, diversityWeight: baseDiversityWeight = 0.3 } = options;
  const relevanceWeight = hasMultipleAnswerTypes ? 0.6 : baseRelevanceWeight; // Lower relevance weight when multiple types
  const diversityWeight = hasMultipleAnswerTypes ? 0.4 : baseDiversityWeight; // Higher diversity weight when multiple types

  // Documents with unique answer types get higher diversity scores
  const diversityAnalyses: DocumentDiversityAnalysis[] = analyses.map(analysis => {
    const uniqueTypes = analysis.answerTypes.filter(
      type => answerTypeFrequency.get(type) === 1
    );
    const diversityScore = uniqueTypes.length > 0 
      ? Math.min(1.0, 0.5 + (uniqueTypes.length * 0.2)) // Boost for unique types
      : hasMultipleAnswerTypes && analysis.answerTypes.length > 0
        ? 0.5 // Medium score for common types when multiple types exist
        : 0.3; // Lower score for common types when single type

    const combinedScore = (analysis.relevanceScore * relevanceWeight) + (diversityScore * diversityWeight);

    return {
      ...analysis,
      diversityScore,
      combinedScore
    };
  });

  // Add remaining documents with simple analysis
  for (const docId of remainingDocs) {
    const docChunkList = docChunks.get(docId) || [];
    const docName = docChunkList[0]?.original_file_name || docId;
    const representativeChunks = docChunkList
      .sort((a, b) => (b.score || 0) - (a.score || 0))
      .slice(0, 3);
    const relevanceScore = representativeChunks.length > 0
      ? representativeChunks.reduce((sum, c) => sum + (c.score || 0), 0) / representativeChunks.length
      : 0;

    diversityAnalyses.push({
      doc_id: docId,
      doc_name: docName,
      answerTypes: ['general_information'],
      diversityScore: 0.3,
      relevanceScore,
      combinedScore: relevanceScore * 0.7 + 0.3 * 0.3,
      chunkCount: docChunkList.length,
      representativeChunks
    });
  }

  // Sort by combined score
  diversityAnalyses.sort((a, b) => b.combinedScore - a.combinedScore);

  logger.info('✅ Diversity analysis complete:', {
    documentsAnalyzed: diversityAnalyses.length,
    uniqueAnswerTypes: new Set(diversityAnalyses.flatMap(a => a.answerTypes)).size,
    topDocuments: diversityAnalyses.slice(0, 5).map(a => ({
      doc: a.doc_name,
      types: a.answerTypes,
      combinedScore: a.combinedScore.toFixed(2)
    }))
  });

  return diversityAnalyses;
}

/**
 * Select diverse chunks considering both relevance and diversity
 * Ensures representation from documents with DIFFERENT answer types
 */
export async function selectDiverseChunks(
  chunks: SearchResult[],
  options: DiversityAnalysisOptions,
  maxChunks: number = 50
): Promise<SearchResult[]> {
  const diversityAnalyses = await analyzeDocumentDiversity(chunks, options);

  // Group chunks by document
  const docChunks = new Map<string, SearchResult[]>();
  for (const chunk of chunks) {
    const docId = chunk.doc_id || 'unknown';
    if (!docChunks.has(docId)) {
      docChunks.set(docId, []);
    }
    docChunks.get(docId)!.push(chunk);
  }

  // Group documents by answer types to ensure representation from each type
  const docsByAnswerType = new Map<AnswerTypeCategory, typeof diversityAnalyses>();
  for (const analysis of diversityAnalyses) {
    for (const answerType of analysis.answerTypes) {
      if (!docsByAnswerType.has(answerType)) {
        docsByAnswerType.set(answerType, []);
      }
      docsByAnswerType.get(answerType)!.push(analysis);
    }
  }

  // Check if we have multiple answer types
  const hasMultipleAnswerTypes = docsByAnswerType.size > 1;
  const uniqueAnswerTypes = Array.from(docsByAnswerType.keys());
  
  logger.info('🔍 Diversity selection analysis:', {
    totalDocuments: diversityAnalyses.length,
    uniqueAnswerTypes: uniqueAnswerTypes.length,
    answerTypes: uniqueAnswerTypes,
    hasMultipleAnswerTypes
  });

  // Select chunks ensuring representation from diverse documents
  const selectedChunks: SearchResult[] = [];
  const selectedDocs = new Set<string>();
  const chunksPerDoc = new Map<string, number>();
  const answerTypesRepresented = new Set<AnswerTypeCategory>();

  // Phase 1: Ensure at least one chunk from each answer type category
  if (hasMultipleAnswerTypes) {
    logger.info('🎯 Ensuring representation from each answer type category');
    for (const [answerType, docs] of docsByAnswerType.entries()) {
      if (selectedChunks.length >= maxChunks) break;
      
      // Sort documents by combined score (relevance + diversity)
      const sortedDocs = docs.sort((a, b) => b.combinedScore - a.combinedScore);
      
      // Get top document for this answer type
      const topDoc = sortedDocs[0];
      if (!topDoc) continue;
      
      const docChunkList = docChunks.get(topDoc.doc_id) || [];
      const sortedChunks = docChunkList.sort((a, b) => (b.score || 0) - (a.score || 0));
      
      // Select top chunk from this document
      if (sortedChunks.length > 0 && !selectedDocs.has(topDoc.doc_id)) {
        const chunk = sortedChunks[0];
        if (!selectedChunks.some(c => c.chunk_id === chunk.chunk_id)) {
          selectedChunks.push(chunk);
          selectedDocs.add(topDoc.doc_id);
          answerTypesRepresented.add(answerType);
          chunksPerDoc.set(topDoc.doc_id, 1);
          
          logger.debug('✅ Selected chunk for answer type:', {
            answerType,
            docId: topDoc.doc_id,
            docName: topDoc.doc_name,
            chunkScore: chunk.score
          });
        }
      }
    }
  }

  // Phase 2: Select top chunks from top diverse documents (by combined score)
  for (const analysis of diversityAnalyses) {
    if (selectedChunks.length >= maxChunks) break;

    // Skip if we already selected from this document
    if (selectedDocs.has(analysis.doc_id)) continue;

    const docChunkList = docChunks.get(analysis.doc_id) || [];
    const sortedChunks = docChunkList.sort((a, b) => (b.score || 0) - (a.score || 0));
    
    // Select top chunks from this document
    // Prioritize documents with unique answer types
    const isUniqueAnswerType = analysis.answerTypes.some(type => 
      docsByAnswerType.get(type)?.length === 1
    );
    const chunksToSelect = isUniqueAnswerType && hasMultipleAnswerTypes
      ? Math.min(3, sortedChunks.length) // More chunks from unique answer type docs
      : selectedDocs.size < 5 
        ? Math.min(2, sortedChunks.length) // More chunks from top 5 diverse docs
        : Math.min(1, sortedChunks.length); // 1 chunk from remaining docs

    for (let i = 0; i < chunksToSelect && selectedChunks.length < maxChunks; i++) {
      if (sortedChunks[i] && !selectedChunks.some(c => c.chunk_id === sortedChunks[i].chunk_id)) {
        selectedChunks.push(sortedChunks[i]);
        selectedDocs.add(analysis.doc_id);
        chunksPerDoc.set(analysis.doc_id, (chunksPerDoc.get(analysis.doc_id) || 0) + 1);
        
        // Track answer types represented
        analysis.answerTypes.forEach(type => answerTypesRepresented.add(type));
      }
    }
  }

  // Phase 3: Fill remaining slots with highest scoring chunks not yet selected
  const remainingChunks = chunks
    .filter(c => !selectedChunks.some(sc => sc.chunk_id === c.chunk_id))
    .sort((a, b) => (b.score || 0) - (a.score || 0));

  for (const chunk of remainingChunks) {
    if (selectedChunks.length >= maxChunks) break;
    selectedChunks.push(chunk);
    if (chunk.doc_id) {
      selectedDocs.add(chunk.doc_id);
      chunksPerDoc.set(chunk.doc_id, (chunksPerDoc.get(chunk.doc_id) || 0) + 1);
    }
  }

  logger.info('✅ Diverse chunk selection complete:', {
    selectedChunks: selectedChunks.length,
    uniqueDocuments: selectedDocs.size,
    answerTypesRepresented: Array.from(answerTypesRepresented),
    chunksPerDocument: Object.fromEntries(chunksPerDoc),
    hasMultipleAnswerTypes,
    answerTypeCoverage: `${answerTypesRepresented.size}/${uniqueAnswerTypes.length}`
  });

  return selectedChunks;
}

/**
 * Identify answer types in chunks using LLM
 */
async function identifyAnswerTypes(
  query: string,
  chunks: SearchResult[]
): Promise<AnswerTypeCategory[]> {
  if (chunks.length === 0) return ['general_information'];

  try {
    const service = await getAIService();
    
    // Build context from chunks
    const context = chunks
      .map((c, i) => `[Chunk ${i + 1}]\n${c.text?.substring(0, 500) || ''}`)
      .join('\n\n');

    const prompt = `Analyze the following document chunks in relation to the query: "${query}"

Chunks:
${context}

Identify what type(s) of information/answers these chunks provide. Choose from:
- 'examination_date': Depositions, examinations, discovery sessions, testimony dates (NOT court appearances)
- 'court_appearance_date': Court hearings, trials, subpoenas for court appearances, court dates
- 'document_production_date': Deadlines for producing documents, document delivery dates
- 'reporting_date': Information about reporting dates or deadlines
- 'deadline_date': Information about deadlines (general)
- 'event_date': Information about event dates (general)
- 'contact_information': Contact details, addresses, phone numbers
- 'financial_amount': Financial information, amounts, costs
- 'document_reference': References to other documents
- 'general_information': General information that doesn't fit other categories
- 'other': Other specific types

CRITICAL: Distinguish between:
- 'examination_date': Legal examinations, depositions, discovery (e.g., "examination on June 19, 2024")
- 'court_appearance_date': Court hearings, trials, subpoenas (e.g., "appear before the court on November 10, 2023")

Return a JSON array of identified types. Example: ["examination_date", "court_appearance_date"]

Answer types:`;

    const response = await service.chat([
      { role: 'user', content: prompt }
    ], {
      maxTokens: 200,
      temperature: 0.1
    });

    // Parse JSON response
    const jsonMatch = response.text.match(/\[[\s\S]*\]/);
    if (jsonMatch) {
      const types = JSON.parse(jsonMatch[0]);
      const validTypes: AnswerTypeCategory[] = [
        'examination_date', 'court_appearance_date', 'reporting_date',
        'deadline_date', 'event_date', 'contact_information',
        'financial_amount', 'document_reference', 'general_information', 'other'
      ];
      const identifiedTypes = types.filter((t: string) => validTypes.includes(t as AnswerTypeCategory));
      
      logger.debug('✅ LLM identified answer types:', {
        query: query.substring(0, 100),
        types: identifiedTypes,
        chunkCount: chunks.length
      });
      
      return identifiedTypes.length > 0 ? identifiedTypes : ['general_information'];
    }
  } catch (error) {
    logger.warn('Failed to identify answer types with LLM, using fallback:', error);
  }

  // Fallback: Enhanced heuristic based on query and chunk text
  return identifyAnswerTypesHeuristic(query, chunks);
}

/**
 * Heuristic-based answer type identification (fallback)
 * Enhanced with better legal term detection and date extraction
 */
function identifyAnswerTypesHeuristic(
  query: string,
  chunks: SearchResult[]
): AnswerTypeCategory[] {
  const queryLower = query.toLowerCase();
  const chunkText = chunks.map(c => c.text?.toLowerCase() || '').join(' ');

  const types: AnswerTypeCategory[] = [];

  // Enhanced examination-related terms (depositions, discovery, testimony)
  const examinationKeywords = [
    'examination', 'exam', 'deposition', 'discovery', 'testimony',
    'depose', 'examine', 'discover', 'testify', 'witness examination',
    'deposition date', 'examination date', 'discovery session'
  ];
  const hasExamination = examinationKeywords.some(kw => 
    queryLower.includes(kw) || chunkText.includes(kw)
  );
  if (hasExamination) {
    types.push('examination_date');
    logger.debug('🔍 Heuristic detected examination_date:', { query: query.substring(0, 100) });
  }

  // Enhanced court appearance terms (hearings, trials, subpoenas, court appearances)
  const courtAppearanceKeywords = [
    'court appearance', 'appear before the court', 'subpoena', 'hearing',
    'trial', 'court date', 'court hearing', 'appear in court',
    'summoned to court', 'court order', 'appearance date'
  ];
  const hasCourtAppearance = courtAppearanceKeywords.some(kw => 
    queryLower.includes(kw) || chunkText.includes(kw)
  );
  if (hasCourtAppearance) {
    types.push('court_appearance_date');
    logger.debug('🔍 Heuristic detected court_appearance_date:', { query: query.substring(0, 100) });
  }

  // Document production terms
  const documentProductionKeywords = [
    'produce documents', 'deliver documents', 'document production',
    'document deadline', 'produce by', 'deliver by', 'document delivery'
  ];
  const hasDocumentProduction = documentProductionKeywords.some(kw => 
    queryLower.includes(kw) || chunkText.includes(kw)
  );
  if (hasDocumentProduction) {
    types.push('deadline_date'); // Using deadline_date as closest match
    logger.debug('🔍 Heuristic detected document_production_date:', { query: query.substring(0, 100) });
  }

  // Reporting terms
  if (queryLower.includes('report') || chunkText.includes('report') || chunkText.includes('reporting')) {
    types.push('reporting_date');
  }

  // Deadline terms
  if (queryLower.includes('deadline') || chunkText.includes('deadline') || chunkText.includes('due date')) {
    types.push('deadline_date');
  }

  // Financial terms
  if (queryLower.includes('amount') || queryLower.includes('cost') || queryLower.includes('price') ||
      chunkText.includes('$') || chunkText.includes('amount') || chunkText.includes('cost')) {
    types.push('financial_amount');
  }

  // Default to general if no specific types found
  if (types.length === 0) {
    types.push('general_information');
  }

  return types;
}

/**
 * Build simple diversity analysis without LLM (for small document sets)
 */
function buildSimpleDiversityAnalysis(
  chunks: SearchResult[],
  docChunks: Map<string, SearchResult[]>
): DocumentDiversityAnalysis[] {
  const analyses: DocumentDiversityAnalysis[] = [];

  for (const [docId, docChunkList] of docChunks.entries()) {
    const docName = docChunkList[0]?.original_file_name || docId;
    const representativeChunks = docChunkList
      .sort((a, b) => (b.score || 0) - (a.score || 0))
      .slice(0, 3);
    const relevanceScore = representativeChunks.length > 0
      ? representativeChunks.reduce((sum, c) => sum + (c.score || 0), 0) / representativeChunks.length
      : 0;

    analyses.push({
      doc_id: docId,
      doc_name: docName,
      answerTypes: ['general_information'],
      diversityScore: 0.5, // Neutral score
      relevanceScore,
      combinedScore: relevanceScore,
      chunkCount: docChunkList.length,
      representativeChunks
    });
  }

  // Sort by relevance score
  analyses.sort((a, b) => b.relevanceScore - a.relevanceScore);

  return analyses;
}

