import { Request, Response } from 'express';
import aiService from '../services/aiService';
import { transformQuery, logQueryTransformation } from '../services/queryTransformationService';
import { createAndProcessQuery } from '../services/queryProcessorService';
import { validateAndFixIndexMapping } from '../services/searchService';
import { ConversationContext } from '../types/queryTransformation';
import { AppDataSource } from '../Database/config/database';
import { ChatSession } from '../Database/models/ChatSession';
import { ChatMessage } from '../Database/models/ChatMessage';
import { QueryProcessingState } from '../Database/models/QueryProcessingState';
import { routeQuery } from '../services/queryRouterService';
import { performMultiLoopSearch } from '../services/multiLoopRagService';
import { 
  getRelevantMemory, 
  addDocumentToMemory, 
  addToQueryHistory,
  getDocumentsFromMemory 
} from '../services/memoryService';
import { sanitizeSourceText } from '../utils/sourceUtils';
import { trackError } from '../services/monitoringService';
import { getDefaultModel } from '../utils/modelUtils';
import logger from '../utils/logger';
import { querySpecStateManager } from '../services/querySpecStateManager';

/**
 * Determine if document context from OpenSearch is needed for memory-based responses
 * Returns true for filter queries, analysis queries, or when specific details are needed
 */
async function shouldUseDocumentContext(
  query: string,
  memoryDocuments: Array<{ docId: string; docName: string; summary: string; keyFacts: string[] }>,
  filterInstructions?: string
): Promise<boolean> {
  // Always use document context for filter queries
  if (filterInstructions) {
    logger.info('📚 Filter instructions detected - document context needed');
    return true;
  }

  // Check for filter/analysis keywords
  const filterKeywords = [
    'filter', 'sort', 'analyze', 'compare', 'summarize', 'extract',
    'find', 'show', 'list', 'which', 'what are', 'details', 'specific',
    'from these', 'from those', 'in these', 'in those', 'among these'
  ];
  
  const queryLower = query.toLowerCase();
  const hasFilterKeyword = filterKeywords.some(keyword => queryLower.includes(keyword));
  
  if (hasFilterKeyword) {
    logger.info('📚 Filter/analysis keyword detected - document context needed');
    return true;
  }

  // If query asks for specific information that might need document details
  const detailKeywords = ['page', 'section', 'clause', 'paragraph', 'quote', 'exact', 'precise'];
  const hasDetailKeyword = detailKeywords.some(keyword => queryLower.includes(keyword));
  
  if (hasDetailKeyword) {
    logger.info('📚 Detail keyword detected - document context needed');
    return true;
  }

  // Default: use document context for better responses
  // This ensures documents are always attached for memory-based responses
  logger.info('📚 Using document context by default for memory responses');
  return true;
}

// Extend Request type to include user
interface AuthenticatedRequest extends Request {
  user?: {
    id?: string;
    tenantId?: string;
    userId?: string;
  };
}

/**
 * Send chat message with RAG
 * Handles the main chat endpoint with query transformation, search, and response generation
 */
export const sendMessage = async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    logger.info('AI Chat API Request received:', {
      method: req.method,
      url: req.url,
      body: req.body,
      user: req.user,
      timestamp: new Date().toISOString()
    });

    const { message, searchOptions = {}, sessionId, searchMode = 'all' } = req.body;
    
    if (!message) {
      logger.warn('Missing message in request');
      return res.status(400).json({ 
        success: false, 
        message: 'Message is required' 
      });
    }

    const userId = req.user?.userId || req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'User not authenticated' });
    }

    // Get or create session
    const session = await getOrCreateSession(userId, sessionId, message);
    if (!session) {
      return res.status(404).json({ success: false, message: 'Session not found or could not be created' });
    }

    logger.debug('Starting smart chat flow...');
    
    // Retrieve conversation context for query transformation
    const { conversationContext, conversationHistory } = await getConversationContext(sessionId, session);

    // Check if unified query analysis is enabled (feature flag)
    let useUnifiedAnalysis = process.env.USE_UNIFIED_QUERY_ANALYSIS === 'true';
    
    let routingDecision: any;
    let querySpec: any;

    if (useUnifiedAnalysis) {
      // Use unified analysis (single LLM call for routing + transformation)
      try {
        const { unifiedQueryAnalysis } = await import('../services/unifiedQueryAnalysisService');
        const unifiedResult = await unifiedQueryAnalysis(
          message,
          sessionId,
          conversationContext,
          conversationHistory,
          searchMode
        );
        routingDecision = unifiedResult.routing;
        querySpec = unifiedResult.querySpec;
        logger.info('✅ Used unified query analysis (single LLM call)');
      } catch (error) {
        logger.warn('⚠️ Unified query analysis failed, falling back to separate calls:', error);
        // Fallback to separate calls
        useUnifiedAnalysis = false;
      }
    }

    if (!useUnifiedAnalysis) {
      // Check for filter refinements BEFORE query transformation
      const conversationHistoryForDetection = conversationHistory.map(m => ({
        type: m.type,
        content: m.content
      }));
      const lowerQuery = message.toLowerCase();
      const filterKeywords = ['only show', 'just show', 'filter out', 'exclude', 'remove'];
      const sortKeywords = ['sort by', 'order by', 'arrange by'];
      const isFilterRefinement = filterKeywords.some(kw => lowerQuery.includes(kw));
      const isSortRefinement = sortKeywords.some(kw => lowerQuery.includes(kw));
      
      if ((isFilterRefinement || isSortRefinement) && sessionId) {
        // Retrieve previous state and mutate QuerySpec
        const previousState = querySpecStateManager.getActiveState(sessionId);
        if (previousState) {
          logger.info('🔄 Filter refinement detected, mutating previous QuerySpec');
          const mutatedQuerySpec = querySpecStateManager.applyFilterRefinement(
            sessionId,
            message
          );
          if (mutatedQuerySpec) {
            // Use mutated QuerySpec
            querySpec = mutatedQuerySpec;
            // Set routing decision to use RAG
            routingDecision = {
              needsExternalRAG: true,
              needsWebSearch: false,
              useMemory: false,
              confidence: 0.9,
              reasoning: 'Filter refinement - re-running search with updated filters'
            };
          }
        }
      }
      
      if (!querySpec) {
        // Step 1: Query Router - Determine processing path
        routingDecision = await routeQuery(message, sessionId, conversationHistory, searchMode);
        logger.info('🔀 Routing decision:', {
          needsRAG: routingDecision.needsExternalRAG,
          needsWeb: routingDecision.needsWebSearch,
          useMemory: routingDecision.useMemory,
          confidence: routingDecision.confidence,
          reasoning: routingDecision.reasoning,
          searchMode: searchMode || 'all'
        });

        // Transform query using Query Transformation Layer
        querySpec = await transformQuery(message, conversationContext);
      }
      
      // Add routing decision to QuerySpec
      querySpec.routing_decision = {
        needsRAG: routingDecision.needsExternalRAG,
        needsWeb: routingDecision.needsWebSearch,
        useMemory: routingDecision.useMemory,
        confidence: routingDecision.confidence,
        reasoning: routingDecision.reasoning
      };
      querySpec.memory_references = routingDecision.memoryReferences || [];
      querySpec.filter_instructions = routingDecision.filterInstructions;
    }

    logger.debug('QuerySpec generated:', {
      intent: querySpec.intent,
      confidence: querySpec.confidence,
      hasParties: (querySpec.parties?.length || 0) > 0,
      hasJurisdictions: (querySpec.jurisdictions?.length || 0) > 0,
      hasTopics: (querySpec.topics?.length || 0) > 0,
      hasDocRefs: (querySpec.doc_refs?.length || 0) > 0,
      routingDecision: querySpec.routing_decision,
      refinedQuery: querySpec.query_text.substring(0, 100) + '...',
    });

    // Use refined query text from QuerySpec
    const refinedQuery = querySpec.query_text || message;
    
    let response: any = {
      text: '',
      model: 'none',
      sources: [],
      documentMatches: [],
      llmContextChunkIds: []
    };
    let effectiveSearchOptions = searchOptions;
    let usedRAG = false;
    let retrievedDocIds: string[] = [];
    
    if (searchMode === 'web') {
      // Simple GPT search without OpenSearch - ONLY for web mode
      logger.info('Using simple GPT search (web mode)');
      response = await aiService.simpleChat(message, {
        tenantId: req.user?.tenantId,
        model: 'gpt-5-chat-latest',
        reasoning: { effort: 'minimal' },
        text: { verbosity: 'medium' },
        ...searchOptions
      });
    } else if (routingDecision.needsWebSearch) {
      // Safety override: Prevent web search for non-web modes
      // This should never happen if routing overrides work correctly, but adding as safety net
      const modeName = searchMode === 'document' ? 'document' : 'database/all';
      logger.warn(`🚨 ${modeName} mode: Routing suggested web search, but ${modeName} mode requires RAG-only. Forcing RAG instead.`);
      routingDecision.needsWebSearch = false;
      if (!routingDecision.needsExternalRAG && !routingDecision.useMemory) {
        routingDecision.needsExternalRAG = true;
      }
      routingDecision.reasoning = `${modeName} mode override: ${routingDecision.reasoning} (web search disabled)`;
      // Update querySpec to keep in sync
      if (querySpec) {
        querySpec.routing_decision = {
          needsRAG: routingDecision.needsExternalRAG,
          needsWeb: false,
          useMemory: routingDecision.useMemory,
          confidence: routingDecision.confidence,
          reasoning: routingDecision.reasoning
        };
      }
      // Fall through to RAG processing below
    } else if (routingDecision.useMemory && !routingDecision.needsExternalRAG) {
      // Answer from memory - but check if document context is needed
      logger.info('Answering from memory');
      const memoryContext = sessionId ? await getRelevantMemory(sessionId, message) : null;
      
      if (memoryContext && memoryContext.documents.length > 0) {
        // Get documents from memory
        const memoryDocs = routingDecision.memoryReferences && routingDecision.memoryReferences.length > 0
          ? await getDocumentsFromMemory(sessionId, routingDecision.memoryReferences)
          : memoryContext.documents;

        // Decision layer: Check if document context is needed
        // For filter queries, analysis queries, or when specific document details are needed,
        // we should search OpenSearch to get better context
        const needsDocumentContext = await shouldUseDocumentContext(
          message,
          memoryDocs,
          routingDecision.filterInstructions
        );

        let ragContext: any = null;
        let searchResults: any[] = [];
        
        if (needsDocumentContext) {
          logger.info('📚 Document context needed - searching OpenSearch with memory document IDs');
          
          // Get document IDs from memory
          const docIds = memoryDocs.map(doc => doc.docId);
          
          // Search OpenSearch with these document IDs and the query
          try {
            const { searchChunksHybrid } = await import('../services/searchService');
            
            // Generate embedding for the query
            const queryVector = await aiService.embed(message);
            const vector = Array.isArray(queryVector) ? queryVector[0].vector : queryVector.vector;
            
            // Search with document IDs filter
            searchResults = await searchChunksHybrid(
              vector,
              message,
              {
                size: 20, // Get relevant chunks
                tenantId: req.user?.tenantId,
                querySpec: {
                  ...querySpec,
                  doc_refs: docIds // Filter by memory document IDs
                }
              }
            );
            
            logger.info(`✅ Found ${searchResults.length} relevant chunks from memory documents`);
            
            // Build RAG context from search results
            if (searchResults.length > 0) {
              ragContext = {
                chunks: searchResults,
                documents: memoryDocs
              };
            }
          } catch (searchError) {
            logger.warn('⚠️ Failed to search OpenSearch for document context:', searchError);
            // Continue with memory-only context
          }
        }

        // Build context from memory (and RAG if available)
        // First, list all available documents prominently
        const docNamesList = memoryDocs.map(doc => doc.docName).join(', ');
        let memoryContextText = `## Available Documents in Memory:\n${docNamesList}\n\n## Document Details:\n${memoryDocs.map(doc => 
          `Document: ${doc.docName} (${doc.docId})\nSummary: ${doc.summary}\nKey Facts: ${doc.keyFacts.join(', ')}`
        ).join('\n\n')}`;

        // Add query history with document information
        if (memoryContext.queryHistory && memoryContext.queryHistory.length > 0) {
          const recentHistory = memoryContext.queryHistory.slice(-5);
          const historyText = recentHistory.map((q, idx) => {
            const isMostRecent = idx === recentHistory.length - 1;
            let text = `${isMostRecent ? '**MOST RECENT QUERY:**\n' : ''}Q: ${q.query}\nA: ${q.response.substring(0, 200)}${q.response.length > 200 ? '...' : ''}`;
            // Add document names if available - make it very prominent
            if (q.documentsUsed && q.documentsUsed.length > 0) {
              const docNames = q.documentsUsed.map(d => d.docName).join(', ');
              text += `\n**📄 Documents used in this response: ${docNames}**`;
            } else if (q.sources && q.sources.length > 0) {
              // Fallback to sources if documentsUsed not available
              const docNames = [...new Set(q.sources.map(s => s.original_file_name))].join(', ');
              text += `\n**📄 Documents used in this response: ${docNames}**`;
            } else if (q.documentIds && q.documentIds.length > 0) {
              // Fallback to documentIds if neither available
              const docNames = q.documentIds.map(id => {
                const doc = memoryDocs.find(d => d.docId === id);
                return doc ? doc.docName : id;
              }).join(', ');
              text += `\n**📄 Documents used in this response: ${docNames}**`;
            }
            return text;
          }).join('\n\n---\n\n');
          
          memoryContextText = `${memoryContextText}\n\n## Recent Query History (with document sources):\n${historyText}`;
        }

        // Add RAG context if available
        if (ragContext && ragContext.chunks.length > 0) {
          const ragText = ragContext.chunks.map((chunk: any, idx: number) => 
            `[Document: ${chunk.original_file_name || chunk.doc_id}, Page ${chunk.page_number || 'N/A'}]\n${chunk.text?.substring(0, 500) || ''}`
          ).join('\n\n---\n\n');
          
          memoryContextText = `${memoryContextText}\n\n## Detailed Document Content:\n${ragText}`;
        }

        // Generate response using memory context (with RAG if available)
        response = await aiService.chatWithMemory(
          message,
          memoryContextText,
          conversationHistory,
          {
            tenantId: req.user?.tenantId,
            querySpec: {
              ...querySpec,
              doc_refs: memoryDocs.map(doc => doc.docId)
            },
            filterInstructions: routingDecision.filterInstructions,
            memoryDocuments: memoryDocs, // Pass memory documents to build sources
            ragContext: ragContext // Pass RAG context to build better sources
          }
        );
        
        retrievedDocIds = memoryDocs.map(doc => doc.docId);
      } else {
        // No memory available, ask for clarification
        response = {
          text: "I don't have enough context from our previous conversation to answer this question. Could you provide more details or ask me to search for new documents?",
          model: 'none',
          sources: [],
          documentMatches: [],
          llmContextChunkIds: []
        };
      }
    } else if (routingDecision.needsExternalRAG) {
      // Enhanced RAG with Task Planning
      logger.info('Performing enhanced RAG with task planning');
      usedRAG = true;
      
      // Determine if we should search in specific documents
      const { docIdFilter, updatedQuerySpec } = determineDocumentFilter(
        querySpec,
        searchMode,
        session
      );

      const { llmLimit, displayLimit } = calculateSearchLimits(searchOptions);

      // Step 1: Task Planning
      const { planTask } = await import('../services/taskPlanningService');
      const taskPlan = await planTask(message, querySpec, conversationContext);
      logger.info('📋 Task plan created:', {
        taskType: taskPlan.taskType,
        retrievalStrategy: taskPlan.retrievalStrategy,
        subTasks: taskPlan.subTasks.length,
        complexity: taskPlan.estimatedComplexity,
        requiresAggregation: taskPlan.requiresAggregation
      });
      
      // Store active state for future filter refinements
      if (sessionId && taskPlan.taskType !== 'FILTER_REFINEMENT' && taskPlan.taskType !== 'SORT_REFINEMENT') {
        querySpecStateManager.setActiveState(sessionId, querySpec, taskPlan);
      }
      
      // Update QuerySpec with task type and retrieval strategy
      querySpec.taskType = taskPlan.taskType;
      querySpec.retrievalStrategy = taskPlan.retrievalStrategy;

      // Step 2: Use Enhanced RAG (with task planning, contextual retrieval, reranking)
      try {
        response = await aiService.chatWithEnhancedRAG(message, {
          ...searchOptions,
          tenantId: req.user?.tenantId,
          docId: docIdFilter,
          maxResults: displayLimit,
          displayLimit,
          llmLimit,
          minScore: searchOptions.minScore ?? 0.6,
          querySpec: {
            ...updatedQuerySpec,
            taskType: taskPlan.taskType,
            retrievalStrategy: taskPlan.retrievalStrategy
          },
          conversationHistory,
          taskPlan,
          // Dynamic filtering options (defaults enable dynamic filtering)
          // Lower default threshold to catch more relevant chunks
          rerankerMinScore: searchOptions.rerankerMinScore ?? 0.6,  // Lowered from 0.7
          useDynamicLimit: searchOptions.useDynamicLimit !== false, // Default to true
          maxDynamicLimit: searchOptions.maxDynamicLimit || Math.max(displayLimit, 30)  // Ensure at least 30
        }, {
          model: searchOptions.model || getDefaultModel(),
          ...searchOptions
        });

        // Step 3: Handle extraction and aggregation if needed
        if (taskPlan.requiresAggregation && response.sources && response.sources.length > 0) {
          const { extractStructuredData } = await import('../services/extractionService');
          const { aggregateData } = await import('../services/aggregationService');
          
          // Extract amounts if task is aggregation
          if (taskPlan.taskType === 'AGGREGATION') {
            const extractionResult = await extractStructuredData({
              query: message,
              chunks: response.sources.map((s: any) => ({
                chunk_id: s.chunk_id,
                doc_id: s.doc_id,
                text: s.text,
                score: s.score
              })) as any[],
              extractionType: 'amounts'
            });

            if (extractionResult.extractedData && Array.isArray(extractionResult.extractedData) && extractionResult.extractedData.length > 0) {
              const aggregationResult = await aggregateData([extractionResult], 'sum');
              
              // Append aggregation result to response
              response.text = `${response.text}\n\n**Total Amount: $${aggregationResult.result.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}**`;
            }
          }
        }

        retrievedDocIds = response.documentMatches?.map((d: any) => d.doc_id || '').filter(Boolean) || [];
      } catch (enhancedError) {
        logger.warn('Enhanced RAG failed:', enhancedError);
        
        // Fall back to multi-loop if enhanced RAG fails
        // Initialize response if it doesn't exist
        if (!response) {
          response = {
            text: '',
            model: 'none',
            sources: [],
            documentMatches: [],
            llmContextChunkIds: []
          };
        }
        
        if (!response.sources || response.sources.length === 0) {
          logger.warn('Falling back to multi-loop search');
        
          // Fallback to multi-loop search
          const effectiveSearchType = searchMode === 'document' 
            ? 'text'
            : (searchOptions.searchType || 'hybrid');
        
          const multiLoopResults = await performMultiLoopSearch(message, {
            tenantId: req.user?.tenantId,
            docId: docIdFilter,
            maxResults: displayLimit,
            minScore: searchOptions.minScore ?? 0.6,
            searchType: effectiveSearchType,
            querySpec: updatedQuerySpec,
            exactMatchThreshold: 0.85,
            relatedMatchThreshold: 0.70,
            similarMatchThreshold: 0.60
          });

          logger.info('Multi-loop search results (fallback):', {
            exact: multiLoopResults.exactMatches.length,
            related: multiLoopResults.relatedMatches.length,
            similar: multiLoopResults.similarDocuments.length,
            total: multiLoopResults.totalCount
          });

          // Combine all results for processing (prioritize exact matches, then related, then similar)
          const allResults = [
            ...multiLoopResults.exactMatches,
            ...multiLoopResults.relatedMatches,
            ...multiLoopResults.similarDocuments
          ];

          // Deduplicate by doc_id - keep best chunk per document
          const docMap = new Map<string, typeof allResults[0]>();
          for (const result of allResults) {
            const docId = result.doc_id;
            if (!docId) continue;
            
            const existing = docMap.get(docId);
            if (!existing || (result.score ?? 0) > (existing.score ?? 0)) {
              // Keep the chunk with highest score for each document
              docMap.set(docId, result);
            }
          }

          // Convert to sources format - one source per document (best chunk)
          const uniqueResults = Array.from(docMap.values())
            .sort((a, b) => (b.score ?? 0) - (a.score ?? 0)) // Sort by score descending
            .slice(0, displayLimit); // Limit to displayLimit

          const sources = uniqueResults.map(result => ({
            chunk_id: result.chunk_id,
            doc_id: result.doc_id,
            original_file_name: result.original_file_name,
            text: result.text,
            score: result.score,
            page_number: result.page_number,
            section_title: result.section_title,
            clause_number: result.clause_number,
            s3_url: result.s3_url,
            s3_key: result.s3_key
          }));

          retrievedDocIds = [...new Set(uniqueResults.map(r => r.doc_id))];
          
          logger.info('📊 Deduplicated results:', {
            beforeDedup: allResults.length,
            afterDedup: uniqueResults.length,
            uniqueDocuments: retrievedDocIds.length
          });

          // Generate response with multi-loop results (fallback)
          const ragSearchOptions = {
            ...searchOptions,
            maxResults: displayLimit,
            displayLimit,
            llmLimit,
            tenantId: req.user?.tenantId,
            docId: docIdFilter,
            minScore: searchOptions.minScore ?? 0.6,
            searchType: effectiveSearchType,
            querySpec: updatedQuerySpec,
            conversationHistory,
            attachedDocuments: session.attachedDocuments || [],
            multiLoopResults // Pass multi-loop results
          };

          response = await aiService.chatWithSearch(
            refinedQuery, 
            ragSearchOptions, 
            undefined, 
            updatedQuerySpec
          );

          // Override sources with multi-loop organized results
          if (response.sources) {
            response.sources = sources;
          }
          
          // Rebuild documentMatches from deduplicated multi-loop results (not from old search)
          const documentMatchesMap = new Map<string, {
            doc_id?: string;
            original_file_name?: string;
            s3_url?: string;
            s3_key?: string;
            bestScore: number;
            totalMatches: number;
            pageNumbers: number[];
            topSnippets: Array<{
              chunk_id: string;
              text: string;
              score?: number;
              page_number?: number;
              section_title?: string;
              clause_number?: string;
            }>;
          }>();

          // Build documentMatches from unique results (one per document)
          for (const result of uniqueResults) {
            const docId = result.doc_id;
            if (!docId) continue;

            const entry = documentMatchesMap.get(docId) ?? {
              doc_id: docId,
              original_file_name: result.original_file_name,
              s3_url: result.s3_url,
              s3_key: result.s3_key,
              bestScore: result.score ?? 0,
              totalMatches: 0,
              pageNumbers: [],
              topSnippets: []
            };

            entry.totalMatches += 1;
            if ((result.score ?? 0) > entry.bestScore) {
              entry.bestScore = result.score ?? 0;
            }
            if (result.page_number && !entry.pageNumbers.includes(result.page_number)) {
              entry.pageNumbers.push(result.page_number);
            }
            if (entry.topSnippets.length < 3) {
              entry.topSnippets.push({
                chunk_id: result.chunk_id,
                text: result.text.substring(0, 500),
                score: result.score,
                page_number: result.page_number,
                section_title: result.section_title,
                clause_number: result.clause_number
              });
            }

            documentMatchesMap.set(docId, entry);
          }

          // Update response with deduplicated documentMatches
          response.documentMatches = Array.from(documentMatchesMap.values())
            .map(entry => ({
              doc_id: entry.doc_id,
              original_file_name: entry.original_file_name,
              s3_url: entry.s3_url,
              s3_key: entry.s3_key,
              bestScore: entry.bestScore,
              totalMatches: entry.totalMatches,
              pageNumbers: entry.pageNumbers.sort((a, b) => a - b),
              topSnippets: entry.topSnippets
            }))
            .sort((a, b) => (b.totalMatches || 0) - (a.totalMatches || 0));

          response.multiLoopResults = multiLoopResults; // Add multi-loop categorization
          effectiveSearchOptions = ragSearchOptions;
          
          logger.info('📊 Final response stats (fallback):', {
            uniqueDocuments: response.documentMatches.length,
            uniqueSources: sources.length,
            exactMatches: multiLoopResults.exactMatches.length,
            relatedMatches: multiLoopResults.relatedMatches.length,
            similarDocuments: multiLoopResults.similarDocuments.length
          });
        }
      }

      // Update memory with retrieved documents (for both enhanced and fallback paths)
      // This runs after both the successful Enhanced RAG path and the fallback path
      if (sessionId && response.sources && response.sources.length > 0) {
        logger.info('💾 Saving documents to memory:', {
          sessionId,
          sourcesCount: response.sources.length,
          retrievedDocIdsCount: retrievedDocIds.length
        });
        
        // Use a Set to track which documents we've already saved to avoid duplicates
        const savedDocIds = new Set<string>();
        
        for (const source of response.sources.slice(0, 10)) {
          const docId = source.doc_id;
          if (!docId || savedDocIds.has(docId)) continue; // Skip if no docId or already saved
          
          try {
            const summary = source.text.substring(0, 500) + (source.text.length > 500 ? '...' : '');
            const keyFacts = extractKeyFacts(source.text);
            
            await addDocumentToMemory(
              sessionId,
              docId,
              source.original_file_name || 'Unknown',
              summary,
              keyFacts,
              refinedQuery,
              {
                score: source.score,
                page_number: source.page_number,
                section_title: source.section_title
              }
            );
            
            savedDocIds.add(docId);
            logger.debug('✅ Added document to memory:', { 
              docId, 
              docName: source.original_file_name,
              totalSaved: savedDocIds.size
            });
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            logger.warn('Failed to add document to memory:', {
              docId,
              error: errorMessage
            });
            
            // Track error metrics
            trackError({
              operation: 'memory_operation',
              errorType: 'non-retryable', // Memory errors are typically non-retryable
              errorMessage,
              timestamp: new Date(),
              context: { docId, operation: 'addDocumentToMemory' }
            });
          }
        }
        
        logger.info('💾 Memory save complete:', {
          totalDocumentsSaved: savedDocIds.size,
          sessionId
        });
      }
      
      // Log query transformation with retrieval outcome
      const topDocIds = (response.sources || []).slice(0, 5).map((s: any) => s.doc_id).filter(Boolean) || [];
      const topDocNames = (response.sources || []).slice(0, 5).map((s: any) => s.original_file_name || 'Unknown') || [];
      
      logQueryTransformation({
        timestamp: new Date(),
        raw_query: message,
        conversation_context: conversationContext || {},
        query_spec: querySpec,
        retrieval_outcome: {
          results_count: (response.sources || []).length,
          top_score: response.sources?.[0]?.score,
          top_doc_ids: topDocIds,
          top_doc_names: topDocNames,
        },
      });
      
      // Handle no context scenario for non-document modes
      const functionCalled = (response as any).functionCalled;

      // Normalized access for optional fields
      const sources = (response as any).sources as any[] | undefined;
      const documentMatches = response.documentMatches as any[] | undefined;

      // A response is considered "valid" if:
      // - We have non-empty text
      // - AND we have either sources or documentMatches (deterministic / RAG success)
      const hasValidResponse =
        typeof response.text === 'string' &&
        response.text.trim().length > 0 &&
        ((sources && sources.length > 0) ||
         (documentMatches && documentMatches.length > 0));

      // Only run no-context handler if:
      // - We don't have a valid response
      // - We're not in 'document' search mode
      // - And the previous conditions indicate "no context"
      const shouldHandleNoContext =
        !hasValidResponse &&
        searchMode !== 'document' &&
        (
          !sources || sources.length === 0 ||
          !response.text || response.text === '' ||
          response.model === 'none' ||
          (functionCalled && functionCalled.name === 'no_relevant_documents')
        );

      if (shouldHandleNoContext) {
        response = await handleNoContextScenario(
          message,
          functionCalled,
          req.user?.tenantId,
          response
        );
      }
    } else {
      // Fallback to original RAG flow
      logger.info('Using fallback RAG flow');
      usedRAG = true;
      
      const { docIdFilter, updatedQuerySpec } = determineDocumentFilter(
        querySpec,
        searchMode,
        session
      );

      const { llmLimit, displayLimit } = calculateSearchLimits(searchOptions);
      const effectiveSearchType = searchMode === 'document' 
        ? 'text'
        : (searchOptions.searchType || 'hybrid');
      
      const ragSearchOptions = {
        ...searchOptions,
        maxResults: displayLimit,
        displayLimit,
        llmLimit,
        tenantId: req.user?.tenantId,
        docId: docIdFilter,
        minScore: searchOptions.minScore ?? 0.7,
        searchType: effectiveSearchType,
        querySpec: updatedQuerySpec,
        conversationHistory,
        attachedDocuments: session.attachedDocuments || [],
      };

      response = await aiService.chatWithSearch(refinedQuery, ragSearchOptions, undefined, updatedQuerySpec);
      effectiveSearchOptions = ragSearchOptions;
      
      if (response.sources) {
        retrievedDocIds = [...new Set(response.sources.map((s: any) => s.doc_id).filter(Boolean))] as string[];
      }
    }

    // Update query history in memory
    if (sessionId) {
      try {
        // Extract documentsUsed and sources from response
        let documentsUsed: Array<{
          docId: string;
          docName: string;
          chunkIds: string[];
          pageNumbers?: number[];
          scores?: number[];
        }> | undefined;
        
        let sourcesForHistory: Array<{
          doc_id: string;
          original_file_name: string;
          chunk_id: string;
          page_number?: number;
        }> | undefined;

        if (response.sources && response.sources.length > 0) {
          // Build sources array for history
          sourcesForHistory = response.sources.map((source: any) => ({
            doc_id: source.doc_id || '',
            original_file_name: source.original_file_name || 'Unknown',
            chunk_id: source.chunk_id || '',
            page_number: source.page_number
          }));

          // Group sources by doc_id to build documentsUsed
          const docMap = new Map<string, {
            docId: string;
            docName: string;
            chunkIds: string[];
            pageNumbers: number[];
            scores: number[];
          }>();

          // Get llmContextChunkIds to filter only chunks actually used by LLM
          const llmChunkIds = new Set(response.llmContextChunkIds || []);

          for (const source of response.sources) {
            const docId = source.doc_id;
            const chunkId = source.chunk_id;
            
            // Only include chunks that were actually sent to LLM
            if (!docId || !chunkId || !llmChunkIds.has(chunkId)) {
              continue;
            }

            if (!docMap.has(docId)) {
              docMap.set(docId, {
                docId,
                docName: source.original_file_name || 'Unknown',
                chunkIds: [],
                pageNumbers: [],
                scores: []
              });
            }

            const docEntry = docMap.get(docId)!;
            if (!docEntry.chunkIds.includes(chunkId)) {
              docEntry.chunkIds.push(chunkId);
              if (source.page_number !== undefined && source.page_number !== null) {
                docEntry.pageNumbers.push(source.page_number);
              }
              if (source.score !== undefined && source.score !== null) {
                docEntry.scores.push(source.score);
              }
            }
          }

          documentsUsed = Array.from(docMap.values());
        }

        await addToQueryHistory(
          sessionId,
          message,
          response.text,
          usedRAG,
          retrievedDocIds,
          documentsUsed,
          sourcesForHistory
        );
      } catch (error) {
        logger.warn('Failed to update query history:', error);
      }
    }

    // Save messages to database
    const messageRepo = AppDataSource.getRepository(ChatMessage);
    const sessionRepo = AppDataSource.getRepository(ChatSession);

    // Save user message
    const userMessage = messageRepo.create({
      session,
      user: { id: userId } as any,
      type: 'user',
      content: message,
      metadata: { searchOptions: effectiveSearchOptions },
      activeDocuments: session.attachedDocuments || []
    });
    await messageRepo.save(userMessage);

    // Save AI response
    const aiMessage = messageRepo.create({
      session,
      user: { id: userId } as any,
      type: 'assistant',
      content: response.text,
      sources: sanitizeSources(response.sources),
      metadata: {
        model: response.model,
        usage: response.usage,
        searchOptions: effectiveSearchOptions,
        documentMatches: sanitizeDocumentMatches(response.documentMatches),
        llmContextChunkIds: response.llmContextChunkIds
      },
      activeDocuments: session.attachedDocuments || []
    });
    await messageRepo.save(aiMessage);

    // Update session
    session.messageCount += 2;
    session.lastMessageAt = new Date();
    await sessionRepo.save(session);

    logger.info('Chat response ready, sending to client...');
    logger.debug('Response sources debug:', {
      hasSources: !!response.sources,
      sourcesLength: response.sources?.length || 0,
      sourcesType: typeof response.sources,
      sampleSource: response.sources?.[0] ? {
        chunk_id: response.sources[0].chunk_id,
        s3_url: response.sources[0].s3_url,
        s3_key: response.sources[0].s3_key,
        original_file_name: response.sources[0].original_file_name
      } : null
    });
    
    const apiResponse = {
      success: true,
      message: 'Message processed successfully',
      data: {
        response: response.text,
        model: response.model,
        usage: response.usage,
        sources: response.sources,
        documentMatches: response.documentMatches,
        llmContextChunkIds: response.llmContextChunkIds,
        similarFiles: response.similarFiles,
        processingInfo: response.processingInfo,
        multiLoopResults: response.multiLoopResults, // Include multi-loop categorization
        sessionId: session.id,
        routingDecision: querySpec.routing_decision // Include routing decision for debugging
      }
    };

    logger.debug('Sending response:', {
      success: apiResponse.success,
      message: apiResponse.message,
      responseLength: response.text.length,
      model: response.model,
      hasUsage: !!response.usage,
      hasSources: !!apiResponse.data.sources,
      sourcesLength: apiResponse.data.sources?.length || 0,
      responsePreview: response.text.substring(0, 100) + '...'
    });

    return res.json(apiResponse);
  } catch (error: any) {
    logger.error('AI chat error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Chat failed', 
      error: error?.message 
    });
  }
};

/**
 * Get or create a chat session
 */
async function getOrCreateSession(
  userId: string,
  sessionId: string | undefined,
  message: string
): Promise<ChatSession | null> {
  const sessionRepo = AppDataSource.getRepository(ChatSession);
  const userRepo = AppDataSource.getRepository('User');

  if (sessionId) {
    // Use existing session
    const foundSession = await sessionRepo.findOne({
      where: { 
        id: sessionId,
        user: { id: userId }
      }
    });

    if (!foundSession) {
      return null;
    }
    return foundSession;
  } else {
    // Create new session
    const user = await userRepo.findOne({ where: { id: userId } });
    if (!user) {
      return null;
    }

    const session = sessionRepo.create({
      user,
      title: message.substring(0, 50) + (message.length > 50 ? '...' : ''),
      status: 'active',
      messageCount: 0
    });
    return await sessionRepo.save(session);
  }
}

/**
 * Get conversation context and history
 */
async function getConversationContext(
  sessionId: string | undefined,
  session: ChatSession
): Promise<{
  conversationContext: ConversationContext | undefined;
  conversationHistory: Array<{ type: 'user' | 'assistant'; content: string }>;
}> {
  const messageRepo = AppDataSource.getRepository(ChatMessage);
  let conversationContext: ConversationContext | undefined;
  let conversationHistory: Array<{ type: 'user' | 'assistant'; content: string }> = [];
  
  if (sessionId) {
    // Fetch recent messages (last 30 for better context)
    const recentMessages = await messageRepo.find({
      where: { session: { id: sessionId } },
      order: { createdAt: 'ASC' }, // Get chronological order
      take: 30,
    });
    
    conversationHistory = recentMessages.map((msg) => ({
      type: msg.type,
      content: msg.content,
    }));
    
    conversationContext = {
      recentMessages: recentMessages.map((msg) => ({
        type: msg.type,
        content: msg.content,
        createdAt: msg.createdAt,
      })),
      attachedDocuments: session.attachedDocuments || [],
      activeDocuments: session.attachedDocuments || [],
    };
  } else if (session.attachedDocuments && session.attachedDocuments.length > 0) {
    conversationContext = {
      attachedDocuments: session.attachedDocuments,
      activeDocuments: session.attachedDocuments,
    };
  }

  return { conversationContext, conversationHistory };
}

/**
 * Determine document filter based on query spec and search mode
 */
function determineDocumentFilter(
  querySpec: any,
  searchMode: string,
  session: ChatSession
): { docIdFilter: string | undefined; updatedQuerySpec: any } {
  let docIdFilter: string | undefined;
  const updatedQuerySpec = { ...querySpec };
  
  if (querySpec.doc_refs && querySpec.doc_refs.length > 0) {
    // Use first doc_ref from QuerySpec (searchService will handle multiple doc_refs via QuerySpec)
    docIdFilter = querySpec.doc_refs[0];
        logger.debug(`Using doc_ref from QuerySpec:`, {
      docId: docIdFilter,
      totalDocRefs: querySpec.doc_refs.length,
    });
  } else if (searchMode === 'document' && session.attachedDocuments && session.attachedDocuments.length > 0) {
    // For document mode, use all attached documents
    // Pass all docIds via QuerySpec so searchService can use terms query for multiple docs
    if (session.attachedDocuments.length === 1) {
      docIdFilter = session.attachedDocuments[0].docId;
          logger.debug(`Searching within attached document:`, {
        docName: session.attachedDocuments[0].docName,
        docId: docIdFilter
      });
    } else {
      // Multiple documents - use first as docIdFilter, but add all to QuerySpec
      docIdFilter = session.attachedDocuments[0].docId;
      // Add all attached document IDs to QuerySpec doc_refs for multi-document search
      if (!updatedQuerySpec.doc_refs) {
        updatedQuerySpec.doc_refs = [];
      }
      session.attachedDocuments.forEach(doc => {
        if (!updatedQuerySpec.doc_refs!.includes(doc.docId)) {
          updatedQuerySpec.doc_refs!.push(doc.docId);
        }
      });
          logger.debug(`Searching within ${session.attachedDocuments.length} attached documents:`, {
        docIds: updatedQuerySpec.doc_refs,
        docNames: session.attachedDocuments.map(d => d.docName)
      });
    }
  } else {
        logger.debug('Searching across all documents');
  }

  return { docIdFilter, updatedQuerySpec };
}

/**
 * Calculate search limits from options
 */
function calculateSearchLimits(searchOptions: any): { llmLimit: number; displayLimit: number } {
  const resolvedLlmLimit = typeof searchOptions.llmLimit === 'number' && Number.isFinite(searchOptions.llmLimit) && searchOptions.llmLimit > 0
    ? Math.floor(searchOptions.llmLimit)
    : 20;
  const resolvedDisplayLimitCandidate = typeof searchOptions.displayLimit === 'number' && Number.isFinite(searchOptions.displayLimit) && searchOptions.displayLimit > 0
    ? Math.floor(searchOptions.displayLimit)
    : Math.max((typeof searchOptions.maxResults === 'number' && Number.isFinite(searchOptions.maxResults) && searchOptions.maxResults > 0
        ? Math.floor(searchOptions.maxResults)
        : 20), 5);
  const llmLimit = Math.max(1, resolvedLlmLimit);
  const displayLimit = Math.max(llmLimit, resolvedDisplayLimitCandidate);

  return { llmLimit, displayLimit };
}

/**
 * Handle no context scenario - return simple message that nothing was found
 */
async function handleNoContextScenario(
  message: string,
  functionCalled: any,
  tenantId: string | undefined,
  response: any
): Promise<any> {
  logger.warn('No RAG context found - returning no results message');
  
  // Generate a simple message using LLM if response is empty
  if (!response.text || response.text.trim() === '') {
    try {
      const simpleResponse = await aiService.simpleChat(
        `The user asked: "${message}". I searched the document database but found no relevant documents matching this query. Provide a helpful, polite response explaining that no documents were found matching their query.`,
        {
          tenantId,
          model: 'gpt-5-chat-latest',
          temperature: 0.7
        }
      );
      response.text = simpleResponse.text;
      response.model = simpleResponse.model;
    } catch (error) {
      logger.error('Failed to generate no-results message:', error);
      // Fallback to simple static message
      response.text = "I couldn't find any documents matching your query in the database. Please try rephrasing your question or check if the documents you're looking for have been uploaded and processed.";
    }
  }
  
  // Clear sources and documentMatches since we have no matching documents
  response.sources = [];
  response.documentMatches = [];
  response.llmContextChunkIds = [];
  response.similarFiles = [];
  response.processingInfo = undefined;

  return response;
}

/**
 * Extract key facts from text (simplified - could be enhanced with LLM)
 */
function extractKeyFacts(text: string): string[] {
  // Simple extraction - look for sentences with important keywords
  const sentences = text.split(/[.!?]+/).filter(s => s.trim().length > 20);
  const keyFacts: string[] = [];
  
  // Look for sentences with legal keywords
  const legalKeywords = ['court', 'order', 'judgment', 'case', 'party', 'plaintiff', 'defendant', 'contract', 'agreement', 'clause'];
  
  for (const sentence of sentences.slice(0, 5)) {
    const lowerSentence = sentence.toLowerCase();
    if (legalKeywords.some(keyword => lowerSentence.includes(keyword))) {
      keyFacts.push(sentence.trim().substring(0, 200));
      if (keyFacts.length >= 5) break;
    }
  }
  
  // If no key facts found, use first few sentences
  if (keyFacts.length === 0 && sentences.length > 0) {
    keyFacts.push(...sentences.slice(0, 3).map(s => s.trim().substring(0, 200)));
  }
  
  return keyFacts;
}

/**
 * Sanitize sources to remove null bytes and other problematic characters for PostgreSQL JSONB
 */
function sanitizeSources(sources: any[] | undefined): any[] | undefined {
  if (!sources) return sources;
  return sources.map(source => ({
    ...source,
    text: sanitizeSourceText(source.text)
  }));
}

/**
 * Sanitize documentMatches text as well
 */
function sanitizeDocumentMatches(matches: any[] | undefined): any[] | undefined {
  if (!matches) return matches;
  return matches.map(match => ({
    ...match,
    topSnippets: match.topSnippets?.map((snippet: any) => ({
      ...snippet,
      text: sanitizeSourceText(snippet.text)
    }))
  }));
}

/**
 * Stream chat message with RAG
 * Handles streaming responses for real-time chat
 */
export const streamMessage = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
  try {
    const { message, searchOptions = {} } = req.body;
    
    if (!message) {
      return res.status(400).json({ 
        success: false, 
        message: 'Message is required' 
      });
    }

    // Set up streaming response
    res.setHeader('Content-Type', 'text/plain');
    res.setHeader('Transfer-Encoding', 'chunked');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    // Use RAG with search for context
    const stream = await aiService.streamWithSearch(message, {
      tenantId: req.user?.tenantId,
      maxResults: searchOptions.maxResults || 5,
      minScore: searchOptions.minScore || 0.7,
      searchType: searchOptions.searchType || 'hybrid',
      ...searchOptions
    });

    // Pipe the stream to the response
    stream.on('data', (chunk) => {
      res.write(chunk);
    });

    stream.on('end', () => {
      res.end();
    });

    stream.on('error', (error) => {
      logger.error('Stream error:', error);
      res.status(500).end('Stream error');
    });

  } catch (error: any) {
    logger.error('AI chat stream error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Chat stream failed', 
      error: error?.message 
    });
  }
};

/**
 * Send async chat message - returns processing ID immediately
 * Handles async processing for long-running queries
 */
export const sendAsyncMessage = async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    logger.info('Async AI Chat API Request received:', {
      method: req.method,
      url: req.url,
      body: req.body,
      user: req.user,
      timestamp: new Date().toISOString()
    });

    const { message, searchOptions = {}, sessionId, searchMode = 'all' } = req.body;
    
    if (!message) {
      return res.status(400).json({ 
        success: false, 
        message: 'Message is required' 
      });
    }

    const userId = req.user?.userId || req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'User not authenticated' });
    }

    // Get or create session
    const session = await getOrCreateSession(userId, sessionId, message);
    if (!session) {
      return res.status(404).json({ success: false, message: 'Session not found or could not be created' });
    }

    // Retrieve conversation context
    const messageRepo = AppDataSource.getRepository(ChatMessage);
    let conversationContext: ConversationContext | undefined;
    let conversationHistory: Array<{ type: 'user' | 'assistant'; content: string }> = [];
    
    if (sessionId) {
      const recentMessages = await messageRepo.find({
        where: { session: { id: sessionId } },
        order: { createdAt: 'ASC' },
        take: 30,
      });
      
      conversationHistory = recentMessages.map((msg) => ({
        type: msg.type,
        content: msg.content,
      }));
      
      conversationContext = {
        recentMessages: recentMessages.map((msg) => ({
          type: msg.type,
          content: msg.content,
          createdAt: msg.createdAt,
        })),
        attachedDocuments: session.attachedDocuments || [],
        activeDocuments: session.attachedDocuments || [],
      };
    } else if (session.attachedDocuments && session.attachedDocuments.length > 0) {
      conversationContext = {
        attachedDocuments: session.attachedDocuments,
        activeDocuments: session.attachedDocuments,
      };
    }

    // Determine docId filter
    let docIdFilter: string | undefined;
    if (searchMode === 'document' && session.attachedDocuments && session.attachedDocuments.length > 0) {
      docIdFilter = session.attachedDocuments[0].docId;
    }

    const { llmLimit, displayLimit } = calculateSearchLimits(searchOptions);

    // For "document" mode, use text-only search (no KNN/vector search) to avoid KNN errors
    // For "all" mode, use hybrid search (vector + text)
    const effectiveSearchType = searchMode === 'document' 
      ? 'text'  // Text-only search for document mode (no KNN)
      : (searchOptions.searchType || 'hybrid');  // Hybrid search for all mode
    
    const effectiveSearchOptions = {
      ...searchOptions,
      maxResults: displayLimit,
      displayLimit,
      llmLimit,
      tenantId: req.user?.tenantId,
      docId: docIdFilter,
      minScore: searchOptions.minScore ?? 0.7,
      searchType: effectiveSearchType,
      conversationHistory, // Pass conversation history for context
    };

    // Create processing state and start async processing
    const processing = await createAndProcessQuery(
      userId,
      message,
      conversationContext,
      effectiveSearchOptions,
      session.id
    );

    return res.json({
      success: true,
      message: 'Query processing started',
      data: {
        processingId: processing.id,
        status: processing.status,
        sessionId: session.id,
        createdAt: processing.createdAt,
      }
    });
  } catch (error: any) {
    logger.error('Async chat error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to start async processing', 
      error: error?.message 
    });
  }
};

/**
 * Simple chat without RAG (for testing)
 */
export const simpleChat = async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const { message } = req.body;
    
    if (!message) {
      return res.status(400).json({ 
        success: false, 
        message: 'Message is required' 
      });
    }

    // Simple chat without search
    const response = await aiService.chat([
      { role: 'user', content: message }
    ]);

    return res.json({
      success: true,
      data: {
        response: response.text,
        model: response.model,
        usage: response.usage
      }
    });
  } catch (error: any) {
    logger.error('Simple AI chat error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Simple chat failed', 
      error: error?.message 
    });
  }
};

/**
 * Test AI service directly (debug endpoint)
 */
export const testAiService = async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const { message = "Chung" } = req.body;
    
    logger.debug('Testing AI service directly with message:', message);
    
    const response = await aiService.chatWithSearch(message, {
      tenantId: req.user?.tenantId,
      maxResults: 3,
      minScore: 0.7,
      searchType: 'hybrid'
    });
    
    logger.debug('AI service response:', {
      hasSources: !!response.sources,
      sourcesLength: response.sources?.length || 0,
      sampleSource: response.sources?.[0] ? {
        chunk_id: response.sources[0].chunk_id,
        s3_url: response.sources[0].s3_url,
        s3_key: response.sources[0].s3_key,
        original_file_name: response.sources[0].original_file_name
      } : null
    });
    
    return res.json({
      success: true,
      data: {
        response: response.text,
        sources: response.sources,
        sourcesCount: response.sources?.length || 0
      }
    });
  } catch (error: any) {
    logger.error('Test AI service error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Test AI service failed', 
      error: error?.message 
    });
  }
};

/**
 * Get processing status and result
 */
export const getProcessingStatus = async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const { processingId } = req.params;
    const userId = req.user?.userId || req.user?.id;
    
    if (!userId) {
      return res.status(401).json({ success: false, message: 'User not authenticated' });
    }

    const processingRepo = AppDataSource.getRepository(QueryProcessingState);
    const processing = await processingRepo.findOne({
      where: { 
        id: processingId,
        user: { id: userId }
      },
      relations: ['session'],
    });

    if (!processing) {
      return res.status(404).json({ 
        success: false, 
        message: 'Processing state not found' 
      });
    }

    return res.json({
      success: true,
      data: {
        id: processing.id,
        status: processing.status,
        rawQuery: processing.rawQuery,
        querySpec: processing.querySpec,
        response: processing.response,
        errorMessage: processing.errorMessage,
        metadata: processing.metadata,
        createdAt: processing.createdAt,
        startedAt: processing.startedAt,
        completedAt: processing.completedAt,
        sessionId: processing.session?.id,
      }
    });
  } catch (error: any) {
    logger.error('Get processing status error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to get processing status', 
      error: error?.message 
    });
  }
};

/**
 * Admin endpoint to validate and fix index mapping
 */
export const fixIndexMapping = async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    logger.info('Admin request to validate and fix index mapping...');
    await validateAndFixIndexMapping();
    
    return res.json({
      success: true,
      message: 'Index mapping validation completed. Check logs for details.'
    });
  } catch (error: any) {
    logger.error('Failed to fix index mapping:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to fix index mapping', 
      error: error?.message 
    });
  }
};

