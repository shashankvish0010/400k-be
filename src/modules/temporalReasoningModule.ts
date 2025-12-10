/**
 * Temporal Reasoning Module
 * 
 * Extracts events, builds timelines, and performs temporal reasoning
 * Designed for Category 3 queries: Timeline / sequence-of-events questions
 * 
 * Target Accuracy: 90%+ (up from 80%)
 */

import { SearchResult } from '../services/searchService';
import logger from '../utils/logger';

export interface TemporalEvent {
  id: string;
  date: string | null;
  dateConfidence: number;
  eventType: string;
  description: string;
  actors: string[];
  location?: string;
  documentSource: string;
  extractedText: string;
  // Relationships to other events
  before?: string[];  // IDs of events that come before this
  after?: string[];   // IDs of events that come after this
  causedBy?: string[];  // IDs of events that caused this
  causes?: string[];    // IDs of events caused by this
}

export interface Timeline {
  events: TemporalEvent[];
  sequences: TemporalSequence[];
  causalChains: CausalChain[];
  gaps: TemporalGap[];
}

export interface TemporalSequence {
  id: string;
  name: string;
  events: TemporalEvent[];
  startDate: string | null;
  endDate: string | null;
}

export interface CausalChain {
  id: string;
  trigger: TemporalEvent;
  effects: TemporalEvent[];
  description: string;
}

export interface TemporalGap {
  description: string;
  beforeEvent: TemporalEvent | null;
  afterEvent: TemporalEvent | null;
  expectedInformation: string;
}

/**
 * Date extraction patterns (comprehensive)
 */
const DATE_PATTERNS: Array<{ pattern: RegExp; format: string }> = [
  { pattern: /\b(\d{1,2}[-\/]\d{1,2}[-\/]\d{4})\b/g, format: 'MM/DD/YYYY' },
  { pattern: /\b(\d{4}-\d{2}-\d{2})\b/g, format: 'YYYY-MM-DD' },
  { pattern: /\b((?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},?\s+\d{4})\b/gi, format: 'Month DD, YYYY' },
  { pattern: /\b(\d{1,2}\s+(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{4})\b/gi, format: 'DD Month YYYY' },
  { pattern: /\b((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\.?\s+\d{1,2},?\s+\d{4})\b/gi, format: 'Mon DD, YYYY' },
];

/**
 * Event type patterns with associated verbs
 */
const EVENT_TYPE_PATTERNS: Array<{ type: string; verbs: RegExp; context?: RegExp }> = [
  { type: 'communication', verbs: /\b(?:sent|received|emailed|called|wrote|telephoned|contacted|spoke|discussed|communicated)\b/i },
  { type: 'agreement', verbs: /\b(?:agreed|signed|executed|entered into|contracted|negotiated)\b/i, context: /\b(?:agreement|contract|deal|MOU|memorandum)\b/i },
  { type: 'payment', verbs: /\b(?:paid|invoiced|billed|remitted|transferred|wire transferred)\b/i },
  { type: 'delivery', verbs: /\b(?:delivered|shipped|sent|received|picked up)\b/i },
  { type: 'meeting', verbs: /\b(?:met|meeting|conference|discussed|convened)\b/i },
  { type: 'filing', verbs: /\b(?:filed|submitted|lodged|served)\b/i },
  { type: 'notice', verbs: /\b(?:notified|informed|advised|alerted|warned)\b/i },
  { type: 'breach', verbs: /\b(?:breached|violated|failed to|defaulted)\b/i },
  { type: 'termination', verbs: /\b(?:terminated|ended|cancelled|ceased)\b/i },
  { type: 'inspection', verbs: /\b(?:inspected|examined|reviewed|audited)\b/i },
  { type: 'complaint', verbs: /\b(?:complained|objected|raised concerns?|disputed)\b/i },
  { type: 'authorization', verbs: /\b(?:authorized|approved|permitted|allowed)\b/i },
  { type: 'denial', verbs: /\b(?:denied|rejected|refused|declined)\b/i },
];

/**
 * Temporal relationship indicators
 */
const TEMPORAL_INDICATORS = {
  before: /\b(?:before|prior to|preceding|earlier than)\b/i,
  after: /\b(?:after|following|subsequent to|later than)\b/i,
  simultaneous: /\b(?:at the same time|simultaneously|concurrently|while)\b/i,
  immediate: /\b(?:immediately|right away|instantly|forthwith)\b/i,
  within: /\b(?:within|in)\s+\d+\s+(?:days?|weeks?|months?|hours?)\b/i,
};

/**
 * Causal relationship indicators
 */
const CAUSAL_INDICATORS = {
  because: /\b(?:because|due to|as a result of|owing to|on account of)\b/i,
  therefore: /\b(?:therefore|thus|consequently|as a result|accordingly|hence)\b/i,
  caused: /\b(?:caused|led to|resulted in|brought about|triggered|prompted)\b/i,
  response: /\b(?:in response to|responding to|as a response)\b/i,
};

/**
 * Actor/entity extraction patterns
 */
const ACTOR_PATTERNS = [
  /\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,3})\b/g,  // Person names
  /\b([A-Z][A-Z\s&]+(?:Inc|LLC|Corp|Ltd|Co|Company|Corporation)\.?)\b/g,  // Company names
  /\b(Plaintiff|Defendant|Petitioner|Respondent|Buyer|Seller|Vendor|Client|Customer)\b/gi,  // Legal roles
];

/**
 * Extract date from text with confidence scoring
 */
export function extractDate(text: string): { date: string | null; confidence: number } {
  for (const { pattern, format } of DATE_PATTERNS) {
    pattern.lastIndex = 0; // Reset regex
    const match = pattern.exec(text);
    if (match) {
      const date = match[1];
      // Higher confidence for ISO format or explicit month names
      const confidence = format === 'YYYY-MM-DD' ? 0.95 : 
                        format.includes('Month') ? 0.9 : 0.8;
      return { date, confidence };
    }
  }
  return { date: null, confidence: 0 };
}

/**
 * Extract event type from text
 */
export function extractEventType(text: string): string {
  for (const { type, verbs, context } of EVENT_TYPE_PATTERNS) {
    if (verbs.test(text)) {
      // If context pattern provided, verify it matches
      if (context && !context.test(text)) {
        continue;
      }
      return type;
    }
  }
  return 'event';  // Generic fallback
}

/**
 * Extract actors from text
 */
export function extractActors(text: string): string[] {
  const actors = new Set<string>();
  
  for (const pattern of ACTOR_PATTERNS) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(text)) !== null) {
      actors.add(match[1]);
    }
  }
  
  return Array.from(actors).slice(0, 5);  // Max 5 actors per event
}

/**
 * Extract temporal event from a sentence or paragraph
 */
export function extractTemporalEvent(
  text: string,
  documentSource: string,
  eventId: string
): TemporalEvent | null {
  // Must have a date to be a temporal event
  const { date, confidence: dateConfidence } = extractDate(text);
  
  if (!date) {
    return null;  // No date = not a temporal event
  }

  // Extract event type
  const eventType = extractEventType(text);

  // Extract actors
  const actors = extractActors(text);

  // Extract a concise description (first sentence or up to 150 chars)
  const sentences = text.match(/[^.!?]+[.!?]+/g) || [text];
  const description = sentences[0].trim().substring(0, 150);

  return {
    id: eventId,
    date,
    dateConfidence,
    eventType,
    description,
    actors,
    documentSource,
    extractedText: text.substring(0, 300),  // Keep excerpt
    before: [],
    after: [],
    causedBy: [],
    causes: []
  };
}

/**
 * Extract all temporal events from document chunks
 */
export function extractAllTemporalEvents(
  chunks: SearchResult[]
): TemporalEvent[] {
  const events: TemporalEvent[] = [];
  let eventIdCounter = 0;

  for (const chunk of chunks) {
    const documentSource = chunk.original_file_name || chunk.doc_id;
    
    // Split text into paragraphs or sentences
    const paragraphs = chunk.text.split(/\n\n+/).filter(p => p.trim().length > 20);
    
    for (const paragraph of paragraphs) {
      const event = extractTemporalEvent(
        paragraph,
        documentSource,
        `event-${++eventIdCounter}`
      );
      
      if (event && event.dateConfidence > 0.6) {
        events.push(event);
      }
    }
  }

  logger.info(`Extracted ${events.length} temporal events from ${chunks.length} chunks`);
  return events;
}

/**
 * Sort events chronologically
 */
export function sortEventsChronologically(events: TemporalEvent[]): TemporalEvent[] {
  return events.sort((a, b) => {
    if (!a.date) return 1;
    if (!b.date) return -1;
    
    try {
      const dateA = new Date(a.date);
      const dateB = new Date(b.date);
      return dateA.getTime() - dateB.getTime();
    } catch {
      return 0;
    }
  });
}

/**
 * Detect temporal relationships between events
 */
export function detectTemporalRelationships(events: TemporalEvent[]): void {
  // For each pair of events, check if temporal relationship is explicit
  for (let i = 0; i < events.length; i++) {
    for (let j = i + 1; j < events.length; j++) {
      const event1 = events[i];
      const event2 = events[j];
      
      // Check event2's text for references to event1
      const combinedText = event2.extractedText + ' ' + event2.description;
      
      if (TEMPORAL_INDICATORS.before.test(combinedText)) {
        // event2 mentions something happened "before" - might be event1
        if (event1.date && event2.date) {
          const date1 = new Date(event1.date);
          const date2 = new Date(event2.date);
          if (date1 < date2) {
            event2.after = event2.after || [];
            event2.after.push(event1.id);
            event1.before = event1.before || [];
            event1.before.push(event2.id);
          }
        }
      }
      
      if (TEMPORAL_INDICATORS.after.test(combinedText)) {
        // event2 mentions something happened "after"
        if (event1.date && event2.date) {
          const date1 = new Date(event1.date);
          const date2 = new Date(event2.date);
          if (date1 < date2) {
            event2.after = event2.after || [];
            event2.after.push(event1.id);
            event1.before = event1.before || [];
            event1.before.push(event2.id);
          }
        }
      }
    }
  }
}

/**
 * Detect causal relationships between events
 */
export function detectCausalRelationships(events: TemporalEvent[]): CausalChain[] {
  const chains: CausalChain[] = [];
  let chainId = 0;

  for (let i = 0; i < events.length; i++) {
    const triggerEvent = events[i];
    const effects: TemporalEvent[] = [];
    
    // Look for events that mention causal language referencing this event
    for (let j = 0; j < events.length; j++) {
      if (i === j) continue;
      
      const potentialEffect = events[j];
      const combinedText = potentialEffect.extractedText + ' ' + potentialEffect.description;
      
      // Check for causal indicators
      let isCausal = false;
      if (CAUSAL_INDICATORS.because.test(combinedText) ||
          CAUSAL_INDICATORS.therefore.test(combinedText) ||
          CAUSAL_INDICATORS.caused.test(combinedText) ||
          CAUSAL_INDICATORS.response.test(combinedText)) {
        
        // Check temporal ordering (cause before effect)
        if (triggerEvent.date && potentialEffect.date) {
          const date1 = new Date(triggerEvent.date);
          const date2 = new Date(potentialEffect.date);
          if (date1 <= date2) {
            isCausal = true;
          }
        }
      }
      
      if (isCausal) {
        effects.push(potentialEffect);
        potentialEffect.causedBy = potentialEffect.causedBy || [];
        potentialEffect.causedBy.push(triggerEvent.id);
        triggerEvent.causes = triggerEvent.causes || [];
        triggerEvent.causes.push(potentialEffect.id);
      }
    }
    
    if (effects.length > 0) {
      chains.push({
        id: `chain-${++chainId}`,
        trigger: triggerEvent,
        effects,
        description: `${triggerEvent.description} → led to ${effects.length} subsequent event(s)`
      });
    }
  }

  logger.info(`Detected ${chains.length} causal chains`);
  return chains;
}

/**
 * Group events into sequences
 */
export function groupIntoSequences(events: TemporalEvent[]): TemporalSequence[] {
  // Group by event type or actors
  const sequenceMap = new Map<string, TemporalEvent[]>();
  
  for (const event of events) {
    const key = event.eventType;
    if (!sequenceMap.has(key)) {
      sequenceMap.set(key, []);
    }
    sequenceMap.get(key)!.push(event);
  }
  
  const sequences: TemporalSequence[] = [];
  let seqId = 0;
  
  for (const [eventType, seqEvents] of sequenceMap.entries()) {
    if (seqEvents.length < 2) continue;  // Need at least 2 events for a sequence
    
    const sorted = sortEventsChronologically(seqEvents);
    const startDate = sorted[0].date;
    const endDate = sorted[sorted.length - 1].date;
    
    sequences.push({
      id: `seq-${++seqId}`,
      name: `${eventType.charAt(0).toUpperCase() + eventType.slice(1)} Sequence`,
      events: sorted,
      startDate,
      endDate
    });
  }
  
  return sequences;
}

/**
 * Identify temporal gaps (missing information)
 */
export function identifyTemporalGaps(events: TemporalEvent[]): TemporalGap[] {
  const gaps: TemporalGap[] = [];
  const sorted = sortEventsChronologically(events);
  
  for (let i = 0; i < sorted.length - 1; i++) {
    const event1 = sorted[i];
    const event2 = sorted[i + 1];
    
    if (!event1.date || !event2.date) continue;
    
    try {
      const date1 = new Date(event1.date);
      const date2 = new Date(event2.date);
      const daysDiff = (date2.getTime() - date1.getTime()) / (1000 * 60 * 60 * 24);
      
      // If gap is more than 90 days, flag it
      if (daysDiff > 90) {
        gaps.push({
          description: `${Math.round(daysDiff)} day gap between events`,
          beforeEvent: event1,
          afterEvent: event2,
          expectedInformation: `What happened between ${event1.date} and ${event2.date}?`
        });
      }
    } catch (e) {
      logger.warn(`Error calculating date gap: ${e}`);
    }
  }
  
  return gaps;
}

/**
 * Build complete timeline with relationships
 */
export function buildTimeline(chunks: SearchResult[]): Timeline {
  logger.info('Building temporal timeline...');
  
  // Step 1: Extract all events
  const events = extractAllTemporalEvents(chunks);
  
  if (events.length === 0) {
    return { events: [], sequences: [], causalChains: [], gaps: [] };
  }
  
  // Step 2: Sort chronologically
  const sortedEvents = sortEventsChronologically(events);
  
  // Step 3: Detect relationships
  detectTemporalRelationships(sortedEvents);
  
  // Step 4: Detect causal chains
  const causalChains = detectCausalRelationships(sortedEvents);
  
  // Step 5: Group into sequences
  const sequences = groupIntoSequences(sortedEvents);
  
  // Step 6: Identify gaps
  const gaps = identifyTemporalGaps(sortedEvents);
  
  logger.info(`Timeline built: ${sortedEvents.length} events, ${sequences.length} sequences, ${causalChains.length} causal chains, ${gaps.length} gaps`);
  
  return {
    events: sortedEvents,
    sequences,
    causalChains,
    gaps
  };
}

/**
 * Format timeline as readable narrative
 */
export function formatTimelineNarrative(timeline: Timeline): string {
  let output = '## TEMPORAL TIMELINE\n\n';
  
  if (timeline.events.length === 0) {
    return output + '*No temporal events found in documents.*\n';
  }
  
  output += `**Total Events:** ${timeline.events.length}\n`;
  output += `**Date Range:** ${timeline.events[0].date || 'Unknown'} to ${timeline.events[timeline.events.length - 1].date || 'Unknown'}\n\n`;
  
  // Causal chains
  if (timeline.causalChains.length > 0) {
    output += '### 🔗 Causal Chains\n\n';
    for (const chain of timeline.causalChains.slice(0, 5)) {
      output += `**${chain.trigger.date}:** ${chain.trigger.description}\n`;
      output += `  ↓ Led to:\n`;
      for (const effect of chain.effects) {
        output += `  - **${effect.date}:** ${effect.description}\n`;
      }
      output += '\n';
    }
  }
  
  // Sequences
  if (timeline.sequences.length > 0) {
    output += '### 📅 Event Sequences\n\n';
    for (const seq of timeline.sequences.slice(0, 3)) {
      output += `**${seq.name}** (${seq.startDate} to ${seq.endDate})\n`;
      for (const event of seq.events.slice(0, 5)) {
        output += `- ${event.date}: ${event.description}\n`;
      }
      if (seq.events.length > 5) {
        output += `  _(and ${seq.events.length - 5} more events)_\n`;
      }
      output += '\n';
    }
  }
  
  // Chronological listing
  output += '### 📜 Chronological Event List\n\n';
  for (const event of timeline.events.slice(0, 20)) {
    const actorStr = event.actors.length > 0 ? ` - Actors: ${event.actors.join(', ')}` : '';
    const confidenceStr = ` (${(event.dateConfidence * 100).toFixed(0)}% confidence)`;
    output += `**${event.date}** - [${event.eventType}] ${event.description}${actorStr}${confidenceStr}\n`;
    output += `  Source: ${event.documentSource}\n\n`;
  }
  
  if (timeline.events.length > 20) {
    output += `\n_(Showing 20 of ${timeline.events.length} total events)_\n\n`;
  }
  
  // Gaps
  if (timeline.gaps.length > 0) {
    output += '### ⚠️ Temporal Gaps (Missing Information)\n\n';
    for (const gap of timeline.gaps.slice(0, 3)) {
      output += `- ${gap.description}\n`;
      output += `  ${gap.expectedInformation}\n\n`;
    }
  }
  
  return output;
}

/**
 * Enhance slave response with temporal reasoning
 */
export function enhanceSlaveWithTemporalReasoning(
  query: string,
  slaveResponse: string,
  chunks: SearchResult[]
): string {
  // Check if query is temporal in nature
  const temporalKeywords = [
    'timeline', 'sequence', 'when', 'before', 'after',
    'chronolog', 'order of events', 'what happened', 'history'
  ];
  
  const isTemporalQuery = temporalKeywords.some(keyword =>
    new RegExp(keyword, 'i').test(query)
  );
  
  if (!isTemporalQuery) {
    return slaveResponse;
  }
  
  // Build timeline
  const timeline = buildTimeline(chunks);
  
  if (timeline.events.length === 0) {
    return slaveResponse;
  }
  
  // Add timeline to response
  const enhancedResponse = slaveResponse + '\n\n--- ENHANCED WITH TEMPORAL REASONING ---\n\n' + formatTimelineNarrative(timeline);
  
  return enhancedResponse;
}

/**
 * Detect if query needs temporal reasoning
 */
export function needsTemporalReasoning(query: string): boolean {
  const temporalPatterns = [
    /timeline|chronolog|sequence|order.*events/i,
    /what.*happened.*(?:before|after|between|during)/i,
    /when.*(?:did|was|were|happened)/i,
    /(?:before|after).*what/i,
    /history.*of/i,
  ];
  
  return temporalPatterns.some(pattern => pattern.test(query));
}

