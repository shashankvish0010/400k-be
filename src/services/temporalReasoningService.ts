/**
 * Temporal Reasoning Service
 * 
 * Handles queries that require understanding of event sequences and temporal relationships:
 * - "after X happened, what did Y do?"
 * - "when did X happen?"
 * - "what happened before Y?"
 * - "what was the sequence of events?"
 */

import { SearchResult } from './searchService';
import { QuerySpec } from '../types/queryTransformation';
import logger from '../utils/logger';
import aiService from './aiService';

export interface TemporalEvent {
  eventId: string;
  description: string;
  timestamp: Date | null;
  relativeTime?: 'before' | 'after' | 'during' | 'unknown';
  entities: string[]; // Who/what was involved
  sourceChunkId: string;
  sourceDocId: string;
  confidence: number;
}

export interface TemporalQuery {
  type: 'after' | 'before' | 'when' | 'sequence' | 'unknown';
  anchorEvent: string; // "Yim returned the computers"
  targetEntity?: string; // "Airtech"
  question: string;
  entities?: string[]; // Entities mentioned in query
}

export interface TemporalReasoningResult {
  events: TemporalEvent[];
  answer: string;
  sequence: TemporalEvent[]; // Ordered sequence of events
  confidence: number;
}

/**
 * Detect if query requires temporal reasoning using LLM-based semantic analysis
 * Replaces hardcoded keyword matching with intelligent semantic understanding
 */
export async function detectTemporalQuery(query: string, querySpec?: QuerySpec): Promise<{
  isTemporal: boolean;
  temporalQuery?: TemporalQuery;
}> {
  logger.info('🧠 Detecting temporal query using LLM semantic analysis:', {
    query: query.substring(0, 100)
  });

  try {
    const prompt = buildTemporalDetectionPrompt(query, querySpec);

    const response = await aiService.chat([
      { role: 'user', content: prompt }
    ], {
      maxTokens: 500,
      temperature: 0.1 // Low temperature for consistent detection
    });

    const result = parseTemporalDetectionResponse(response.text, query, querySpec);
    
    logger.info('✅ Temporal detection result:', {
      isTemporal: result.isTemporal,
      type: result.temporalQuery?.type,
      confidence: result.isTemporal ? 'detected' : 'not detected'
    });

    return result;
  } catch (error) {
    logger.error('❌ Temporal detection failed, returning non-temporal:', error);
    // Conservative fallback: assume not temporal
    return { isTemporal: false };
  }
}

/**
 * Build prompt for temporal query detection
 */
function buildTemporalDetectionPrompt(query: string, querySpec?: QuerySpec): string {
  const hasParties = (querySpec?.parties?.length || 0) > 0;
  const parties = hasParties ? (querySpec?.parties?.join(', ') || 'None') : 'None';

  return `You are an expert at detecting temporal queries - queries that require understanding of event sequences and time relationships.

## User Query:
"${query}"

## Query Context:
- Parties mentioned: ${parties}
- Has date range: ${querySpec?.date_range ? 'Yes' : 'No'}

## Temporal Query Types:

1. **AFTER**: Queries asking what happened after a specific event
   - Example: "after Yim returned the computers, what did Airtech do?"
   - Example: "what happened following the merger?"
   - NOT temporal: "after reviewing the purchase order" (this is about document review, not event sequence)

2. **BEFORE**: Queries asking what happened before a specific event
   - Example: "what happened before the contract was signed?"
   - Example: "what did they do prior to the merger?"

3. **WHEN**: Queries asking when a specific event occurred
   - Example: "when did Yim leave Airtech?"
   - Example: "what date was the contract signed?"

4. **SEQUENCE**: Queries asking for chronological sequence of events
   - Example: "what was the sequence of events?"
   - Example: "show me the timeline of what happened"
   - NOT temporal: "purchase order" (this is a document type, not temporal)

## CRITICAL: False Positive Prevention

DO NOT classify as temporal if:
- Query mentions "purchase order" or "PO" (these are document types, not temporal)
- Query mentions "order" in context of document ordering or sorting
- Query is about document structure or organization, not event sequences
- Query asks about document types or categories

## Your Task:

Analyze the query semantically (not by keywords) and determine if it requires temporal reasoning.

Return JSON:
{
  "isTemporal": true or false,
  "temporalQuery": {
    "type": "after" | "before" | "when" | "sequence" | null,
    "anchorEvent": "description of the anchor event if temporal",
    "targetEntity": "entity mentioned if applicable",
    "confidence": 0.0-1.0
  } | null
}

**IMPORTANT**: 
- Understand semantics, not keywords
- "Purchase order" is NOT temporal - it's a document type
- Only classify as temporal if query asks about event sequences or time relationships
- Be conservative - if uncertain, set isTemporal to false`;
}

/**
 * Parse LLM response for temporal detection
 */
function parseTemporalDetectionResponse(
  responseText: string,
  query: string,
  querySpec?: QuerySpec
): {
  isTemporal: boolean;
  temporalQuery?: TemporalQuery;
} {
  try {
    const jsonMatch = responseText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return { isTemporal: false };
    }

    const parsed = JSON.parse(jsonMatch[0]);

    if (!parsed.isTemporal || !parsed.temporalQuery) {
      return { isTemporal: false };
    }

    const temporalQuery = parsed.temporalQuery;
    const validTypes = ['after', 'before', 'when', 'sequence'];
    const type = validTypes.includes(temporalQuery.type) 
      ? temporalQuery.type 
      : 'unknown';

    // Extract entities
    const entities: string[] = [];
    if (querySpec?.parties) {
      entities.push(...querySpec.parties);
    }
    if (temporalQuery.targetEntity) {
      entities.push(temporalQuery.targetEntity);
    }

    return {
      isTemporal: true,
      temporalQuery: {
        type: type as TemporalQuery['type'],
        anchorEvent: temporalQuery.anchorEvent || '',
        targetEntity: temporalQuery.targetEntity,
        question: query,
        entities: entities.length > 0 ? entities : undefined
      }
    };
  } catch (error) {
    logger.error('Failed to parse temporal detection response:', error);
    return { isTemporal: false };
  }
}

/**
 * Extract temporal events from chunks
 */
export async function extractTemporalEvents(
  chunks: SearchResult[],
  query: string,
  querySpec?: QuerySpec
): Promise<TemporalEvent[]> {
  logger.info('🕐 Extracting temporal events from chunks:', {
    chunkCount: chunks.length,
    query: query.substring(0, 100)
  });
  
  if (chunks.length === 0) {
    return [];
  }
  
  // Build context from chunks
  const chunksText = chunks.map((c, i) => 
    `[Chunk ${i + 1} - Doc: ${c.original_file_name || c.doc_id}]\n${c.text?.substring(0, 1000) || ''}`
  ).join('\n\n---\n\n');
  
  const prompt = `Extract temporal events (actions, occurrences, happenings) from the following document chunks in relation to the query: "${query}"

Document chunks:
${chunksText}

For each event mentioned, extract:
1. Event description (what happened)
2. Timestamp/date if mentioned
3. Entities involved (who/what)
4. Relative time relationship (before/after/during) if mentioned

Return a JSON array of events:
[
  {
    "description": "Yim returned the computers",
    "timestamp": "2020-01-15" or null,
    "entities": ["Yim"],
    "relativeTime": "before" or "after" or "during" or null,
    "confidence": 0.9
  },
  ...
]

Focus on events that relate to the query. Extract events with their temporal relationships.`;

  try {
    const response = await aiService.chat([
      { 
        role: 'system', 
        content: 'You are a temporal event extractor. Extract events with their timestamps and temporal relationships from documents.' 
      },
      { role: 'user', content: prompt }
    ], {
      maxTokens: 2000,
      temperature: 0.1
    });
    
    // Parse JSON response
    const jsonMatch = response.text.match(/\[[\s\S]*\]/);
    if (jsonMatch) {
      const events = JSON.parse(jsonMatch[0]);
      
      // Map to TemporalEvent format
      const temporalEvents: TemporalEvent[] = events.map((event: any, index: number) => {
        const sourceChunk = chunks[Math.min(index, chunks.length - 1)];
        return {
          eventId: `event_${index}_${Date.now()}`,
          description: event.description || '',
          timestamp: event.timestamp ? new Date(event.timestamp) : null,
          relativeTime: event.relativeTime || 'unknown',
          entities: event.entities || [],
          sourceChunkId: sourceChunk.chunk_id || '',
          sourceDocId: sourceChunk.doc_id || '',
          confidence: event.confidence || 0.7
        };
      });
      
      logger.info('✅ Extracted temporal events:', {
        eventCount: temporalEvents.length,
        events: temporalEvents.map(e => ({
          description: e.description.substring(0, 50),
          timestamp: e.timestamp,
          entities: e.entities
        }))
      });
      
      return temporalEvents;
    }
  } catch (error) {
    logger.warn('⚠️ Failed to extract temporal events with LLM:', error);
  }
  
  // Fallback: Simple extraction based on dates in chunks
  return extractTemporalEventsFallback(chunks, query);
}

/**
 * Fallback: Extract events using date patterns
 */
function extractTemporalEventsFallback(
  chunks: SearchResult[],
  query: string
): TemporalEvent[] {
  const events: TemporalEvent[] = [];
  
  // Extract dates from chunks and create simple events
  chunks.forEach((chunk, index) => {
    const text = chunk.text || '';
    
    // Find dates in text
    const datePattern = /\b(\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{4}|\w+\s+\d{1,2},\s+\d{4})\b/g;
    const dates = text.match(datePattern);
    
    if (dates && dates.length > 0) {
      dates.forEach((dateStr, dateIndex) => {
        try {
          const date = new Date(dateStr);
          if (!isNaN(date.getTime())) {
            events.push({
              eventId: `event_${index}_${dateIndex}_${Date.now()}`,
              description: text.substring(0, 100).trim(),
              timestamp: date,
              relativeTime: 'unknown',
              entities: [],
              sourceChunkId: chunk.chunk_id || '',
              sourceDocId: chunk.doc_id || '',
              confidence: 0.5
            });
          }
        } catch {
          // Invalid date, skip
        }
      });
    }
  });
  
  return events;
}

/**
 * Answer temporal query using extracted events
 */
export async function answerTemporalQuery(
  events: TemporalEvent[],
  temporalQuery: TemporalQuery,
  chunks: SearchResult[]
): Promise<TemporalReasoningResult> {
  logger.info('🕐 Answering temporal query:', {
    queryType: temporalQuery.type,
    anchorEvent: temporalQuery.anchorEvent,
    targetEntity: temporalQuery.targetEntity,
    eventCount: events.length
  });
  
  // Sort events by timestamp (if available)
  const sortedEvents = [...events].sort((a, b) => {
    if (a.timestamp && b.timestamp) {
      return a.timestamp.getTime() - b.timestamp.getTime();
    }
    if (a.timestamp) return -1;
    if (b.timestamp) return 1;
    return 0;
  });
  
  // Find anchor event
  const anchorEvent = findAnchorEvent(events, temporalQuery.anchorEvent);
  
  let answer = '';
  let relevantEvents: TemporalEvent[] = [];
  
  if (temporalQuery.type === 'after') {
    if (anchorEvent && anchorEvent.timestamp) {
      // Find events after anchor
      const anchorTimestamp = anchorEvent.timestamp; // Store in variable to avoid null check issue
      relevantEvents = sortedEvents.filter(e => 
        e.timestamp && e.timestamp > anchorTimestamp
      );
      
      // Filter by target entity if specified
      if (temporalQuery.targetEntity) {
        relevantEvents = relevantEvents.filter(e =>
          e.entities.some(entity => 
            entity.toLowerCase().includes(temporalQuery.targetEntity!.toLowerCase())
          )
        );
      }
    } else {
      // No timestamp, use semantic matching
      relevantEvents = events.filter(e => {
        const eventText = e.description.toLowerCase();
        const anchorText = temporalQuery.anchorEvent.toLowerCase();
        // Check if event mentions anchor or comes after it semantically
        return eventText.includes(anchorText) || 
               (temporalQuery.targetEntity && 
                e.entities.some(entity => 
                  entity.toLowerCase().includes(temporalQuery.targetEntity!.toLowerCase())
                ));
      });
    }
    
    answer = buildTemporalAnswer(relevantEvents, temporalQuery, 'after');
    
  } else if (temporalQuery.type === 'before') {
    if (anchorEvent && anchorEvent.timestamp) {
      relevantEvents = sortedEvents.filter(e => 
        e.timestamp && e.timestamp < anchorEvent.timestamp!
      );
    } else {
      relevantEvents = events.filter(e => {
        const eventText = e.description.toLowerCase();
        const anchorText = temporalQuery.anchorEvent.toLowerCase();
        return eventText.includes(anchorText);
      });
    }
    
    answer = buildTemporalAnswer(relevantEvents, temporalQuery, 'before');
    
  } else if (temporalQuery.type === 'when') {
    if (anchorEvent && anchorEvent.timestamp) {
      answer = `The event "${temporalQuery.anchorEvent}" occurred on ${anchorEvent.timestamp.toLocaleDateString()}.`;
    } else if (anchorEvent) {
      answer = `The event "${temporalQuery.anchorEvent}" is mentioned in the documents, but no specific date was found.`;
    } else {
      answer = `I could not find information about when "${temporalQuery.anchorEvent}" occurred.`;
    }
    relevantEvents = anchorEvent ? [anchorEvent] : [];
    
  } else if (temporalQuery.type === 'sequence') {
    answer = buildSequenceAnswer(sortedEvents);
    relevantEvents = sortedEvents;
  }
  
  return {
    events: relevantEvents,
    answer,
    sequence: sortedEvents,
    confidence: relevantEvents.length > 0 ? 0.8 : 0.3
  };
}

/**
 * Find anchor event by matching description
 */
function findAnchorEvent(
  events: TemporalEvent[],
  anchorDescription: string
): TemporalEvent | null {
  const anchorLower = anchorDescription.toLowerCase();
  
  // Try exact match first
  let match = events.find(e => 
    e.description.toLowerCase().includes(anchorLower) ||
    anchorLower.includes(e.description.toLowerCase())
  );
  
  if (match) return match;
  
  // Try partial match
  const keywords = anchorDescription.toLowerCase().split(/\s+/).filter(w => w.length > 3);
  match = events.find(e => {
    const eventLower = e.description.toLowerCase();
    return keywords.some(keyword => eventLower.includes(keyword));
  });
  
  return match || null;
}

/**
 * Build answer for after/before queries
 */
function buildTemporalAnswer(
  events: TemporalEvent[],
  temporalQuery: TemporalQuery,
  type: 'after' | 'before'
): string {
  if (events.length === 0) {
    return `I could not find any events ${type} "${temporalQuery.anchorEvent}".`;
  }
  
  const eventDescriptions = events.map(e => {
    const dateStr = e.timestamp ? ` on ${e.timestamp.toLocaleDateString()}` : '';
    return `- ${e.description}${dateStr}`;
  }).join('\n');
  
  const entityFilter = temporalQuery.targetEntity 
    ? ` by ${temporalQuery.targetEntity}` 
    : '';
  
  return `The following events occurred ${type} "${temporalQuery.anchorEvent}"${entityFilter}:\n\n${eventDescriptions}`;
}

/**
 * Build answer for sequence queries
 */
function buildSequenceAnswer(events: TemporalEvent[]): string {
  if (events.length === 0) {
    return 'I could not find a sequence of events in the documents.';
  }
  
  const sequence = events.map((e, i) => {
    const dateStr = e.timestamp ? ` (${e.timestamp.toLocaleDateString()})` : '';
    return `${i + 1}. ${e.description}${dateStr}`;
  }).join('\n');
  
  return `Here is the chronological sequence of events:\n\n${sequence}`;
}

/**
 * Main function: Process temporal query
 */
export async function processTemporalQuery(
  query: string,
  chunks: SearchResult[],
  querySpec?: QuerySpec
): Promise<TemporalReasoningResult> {
  // Detect if it's a temporal query (now async LLM-based)
  const detection = await detectTemporalQuery(query, querySpec);
  
  if (!detection.isTemporal || !detection.temporalQuery) {
    return {
      events: [],
      answer: 'This query does not require temporal reasoning.',
      sequence: [],
      confidence: 0
    };
  }
  
  // Extract events
  const events = await extractTemporalEvents(chunks, query, querySpec);
  
  // Answer query
  const result = await answerTemporalQuery(events, detection.temporalQuery, chunks);
  
  return result;
}

