/**
 * Procedural Posture Parser
 * 
 * Extracts procedural information from court orders, motions, and legal documents
 * Designed for Category 9 queries: Procedural posture questions
 * 
 * Target Accuracy: 90%+ (up from 80%)
 */

import { SearchResult } from '../services/searchService';
import logger from './logger';

export interface ProceduralEvent {
  eventType: 'motion' | 'order' | 'ruling' | 'hearing' | 'deadline' | 'filing';
  date: string | null;
  description: string;
  party?: string;
  outcome?: 'granted' | 'denied' | 'granted_in_part' | 'pending' | 'continued' | 'withdrawn';
  motionType?: string;
  deadlineType?: string;
  documentSource: string;
  confidence: number;
}

export interface ProceduralTimeline {
  events: ProceduralEvent[];
  currentStatus: string;
  pendingMotions: string[];
  upcomingDeadlines: Array<{ date: string; description: string }>;
}

/**
 * Motion type patterns
 */
const MOTION_PATTERNS: Array<{ type: string; pattern: RegExp }> = [
  { type: 'Motion to Dismiss', pattern: /motion\s+to\s+dismiss/i },
  { type: 'Motion for Summary Judgment', pattern: /motion\s+for\s+summary\s+judgment/i },
  { type: 'Motion to Compel', pattern: /motion\s+to\s+compel/i },
  { type: 'Motion for Preliminary Injunction', pattern: /motion\s+for\s+(?:preliminary|temporary)\s+injunction/i },
  { type: 'Motion to Strike', pattern: /motion\s+to\s+strike/i },
  { type: 'Motion in Limine', pattern: /motion\s+in\s+limine/i },
  { type: 'Motion for Judgment on the Pleadings', pattern: /motion\s+for\s+judgment\s+on\s+the\s+pleadings/i },
  { type: 'Motion to Amend', pattern: /motion\s+(?:to|for)\s+(?:amend|leave\s+to\s+amend)/i },
  { type: 'Motion for Class Certification', pattern: /motion\s+for\s+class\s+certification/i },
  { type: 'Motion for Protective Order', pattern: /motion\s+for\s+(?:a\s+)?protective\s+order/i },
  { type: 'Motion to Quash', pattern: /motion\s+to\s+quash/i },
  { type: 'Motion for Sanctions', pattern: /motion\s+for\s+sanctions/i },
  { type: 'Motion to Continue', pattern: /motion\s+(?:to|for)\s+(?:continue|continuance)/i },
  { type: 'Motion for Reconsideration', pattern: /motion\s+for\s+reconsideration/i },
  { type: 'Motion for Attorney\'s Fees', pattern: /motion\s+for\s+attorney'?s?\s+fees/i },
];

/**
 * Order/ruling outcome patterns
 */
const OUTCOME_PATTERNS: Array<{ outcome: ProceduralEvent['outcome']; pattern: RegExp }> = [
  { outcome: 'granted', pattern: /(?:is|are|was|were|hereby)\s+(?:GRANTED|granted|ALLOWED|allowed)/i },
  { outcome: 'denied', pattern: /(?:is|are|was|were|hereby)\s+(?:DENIED|denied|REJECTED|rejected)/i },
  { outcome: 'granted_in_part', pattern: /(?:GRANTED IN PART|granted in part|PARTIALLY GRANTED|partially granted)/i },
  { outcome: 'pending', pattern: /(?:pending|under\s+(?:submission|advisement|consideration))/i },
  { outcome: 'continued', pattern: /(?:continued|postponed|rescheduled)/i },
  { outcome: 'withdrawn', pattern: /(?:withdrawn|voluntarily dismissed)/i },
];

/**
 * Date extraction patterns
 */
const DATE_PATTERNS = [
  /\b(\d{1,2}[-\/]\d{1,2}[-\/]\d{2,4})\b/g,
  /\b((?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},?\s+\d{4})\b/gi,
  /\b(\d{4}-\d{2}-\d{2})\b/g,
];

/**
 * Deadline type patterns
 */
const DEADLINE_PATTERNS: Array<{ type: string; pattern: RegExp }> = [
  { type: 'Discovery Deadline', pattern: /discovery.*(?:deadline|close|cutoff)/i },
  { type: 'Expert Disclosure Deadline', pattern: /expert.*(?:disclosure|designation|report).*(?:deadline|due)/i },
  { type: 'Motion Deadline', pattern: /(?:dispositive\s+)?motion.*(?:deadline|due|filed\s+by)/i },
  { type: 'Trial Date', pattern: /trial.*(?:date|scheduled|set\s+for)/i },
  { type: 'Pretrial Conference', pattern: /(?:pretrial|pre-trial).*conference/i },
  { type: 'Response Due', pattern: /response.*(?:due|deadline|filed\s+by)/i },
  { type: 'Reply Due', pattern: /reply.*(?:due|deadline|filed\s+by)/i },
  { type: 'Amendment Deadline', pattern: /(?:amend|amendment).*(?:deadline|due)/i },
];

/**
 * Party name extraction patterns
 */
const PARTY_PATTERNS = [
  /(?:Plaintiff|Defendant|Petitioner|Respondent|Movant|Moving\s+Party)(?:'s?)?/gi,
  /(?:by|from)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,3})/g,
];

/**
 * Extract motion information from text
 */
export function extractMotion(
  text: string,
  documentSource: string
): ProceduralEvent | null {
  // Identify motion type
  let motionType: string | undefined;
  let confidence = 0.3; // Base confidence for finding a motion

  for (const { type, pattern } of MOTION_PATTERNS) {
    if (pattern.test(text)) {
      motionType = type;
      confidence += 0.3;
      break;
    }
  }

  if (!motionType) {
    // Fallback: generic motion
    if (/\bmotion\b/i.test(text)) {
      motionType = 'Motion (type not specified)';
      confidence += 0.1;
    } else {
      return null;
    }
  }

  // Extract date
  let date: string | null = null;
  for (const datePattern of DATE_PATTERNS) {
    const match = text.match(datePattern);
    if (match) {
      date = match[1];
      confidence += 0.2;
      break;
    }
  }

  // Extract party
  let party: string | undefined;
  const partyMatch = text.match(/(?:Plaintiff|Defendant|Petitioner|Respondent|Movant)(?:'s?)?/i);
  if (partyMatch) {
    party = partyMatch[0];
    confidence += 0.1;
  }

  // Extract outcome (if motion has been ruled on)
  let outcome: ProceduralEvent['outcome'] | undefined;
  for (const { outcome: outcomeName, pattern } of OUTCOME_PATTERNS) {
    if (pattern.test(text)) {
      outcome = outcomeName;
      confidence += 0.2;
      break;
    }
  }

  const description = `${party ? party + "'s " : ''}${motionType}${outcome ? ` - ${outcome.toUpperCase()}` : ''}`;

  return {
    eventType: 'motion',
    date,
    description,
    party,
    outcome,
    motionType,
    documentSource,
    confidence: Math.min(confidence, 1.0)
  };
}

/**
 * Extract order/ruling information from text
 */
export function extractOrder(
  text: string,
  documentSource: string
): ProceduralEvent | null {
  // Check if this is an order document
  if (!/\b(?:ORDER|RULING|MINUTE ORDER|MEMORANDUM AND ORDER)\b/i.test(text)) {
    return null;
  }

  let confidence = 0.4; // Base confidence for finding an order

  // Extract date
  let date: string | null = null;
  for (const datePattern of DATE_PATTERNS) {
    const match = text.match(datePattern);
    if (match) {
      date = match[1];
      confidence += 0.2;
      break;
    }
  }

  // Extract outcome
  let outcome: ProceduralEvent['outcome'] | undefined;
  for (const { outcome: outcomeName, pattern } of OUTCOME_PATTERNS) {
    if (pattern.test(text)) {
      outcome = outcomeName;
      confidence += 0.3;
      break;
    }
  }

  // Extract related motion type (if order is ruling on a motion)
  let motionType: string | undefined;
  for (const { type, pattern } of MOTION_PATTERNS) {
    if (pattern.test(text)) {
      motionType = type;
      confidence += 0.1;
      break;
    }
  }

  const description = motionType 
    ? `Order on ${motionType}${outcome ? ` - ${outcome.toUpperCase()}` : ''}`
    : `Court Order${outcome ? ` - ${outcome.toUpperCase()}` : ''}`;

  return {
    eventType: 'order',
    date,
    description,
    outcome,
    motionType,
    documentSource,
    confidence: Math.min(confidence, 1.0)
  };
}

/**
 * Extract deadline information from text
 */
export function extractDeadline(
  text: string,
  documentSource: string
): ProceduralEvent | null {
  let confidence = 0.3;
  let deadlineType: string | undefined;
  let date: string | null = null;

  // Check for deadline keywords
  if (!/\b(?:deadline|due|by|on or before|no later than)\b/i.test(text)) {
    return null;
  }

  // Identify deadline type
  for (const { type, pattern } of DEADLINE_PATTERNS) {
    if (pattern.test(text)) {
      deadlineType = type;
      confidence += 0.3;
      break;
    }
  }

  if (!deadlineType) {
    // Generic deadline
    deadlineType = 'Deadline';
    confidence += 0.1;
  }

  // Extract date
  for (const datePattern of DATE_PATTERNS) {
    const match = text.match(datePattern);
    if (match) {
      date = match[1];
      confidence += 0.3;
      break;
    }
  }

  if (!date) {
    // No date found, low confidence
    confidence = 0.2;
  }

  const description = `${deadlineType}${date ? ` - ${date}` : ''}`;

  return {
    eventType: 'deadline',
    date,
    description,
    deadlineType,
    documentSource,
    confidence: Math.min(confidence, 1.0)
  };
}

/**
 * Extract hearing information from text
 */
export function extractHearing(
  text: string,
  documentSource: string
): ProceduralEvent | null {
  if (!/\b(?:hearing|oral argument|conference|trial)\b/i.test(text)) {
    return null;
  }

  let confidence = 0.3;
  let date: string | null = null;
  let hearingType = 'Hearing';

  // Specific hearing types
  if (/oral\s+argument/i.test(text)) {
    hearingType = 'Oral Argument';
    confidence += 0.2;
  } else if (/status\s+conference/i.test(text)) {
    hearingType = 'Status Conference';
    confidence += 0.2;
  } else if (/pretrial\s+conference/i.test(text)) {
    hearingType = 'Pretrial Conference';
    confidence += 0.2;
  } else if (/trial/i.test(text)) {
    hearingType = 'Trial';
    confidence += 0.3;
  }

  // Extract date
  for (const datePattern of DATE_PATTERNS) {
    const match = text.match(datePattern);
    if (match) {
      date = match[1];
      confidence += 0.3;
      break;
    }
  }

  // Extract time if present
  const timeMatch = text.match(/(\d{1,2}:\d{2}\s*(?:AM|PM|a\.m\.|p\.m\.))/i);
  const time = timeMatch ? ` at ${timeMatch[1]}` : '';

  const description = `${hearingType}${date ? ` - ${date}` : ''}${time}`;

  return {
    eventType: 'hearing',
    date,
    description,
    documentSource,
    confidence: Math.min(confidence, 1.0)
  };
}

/**
 * Extract all procedural events from a document chunk
 */
export function extractProceduralEvents(
  chunk: SearchResult
): ProceduralEvent[] {
  const events: ProceduralEvent[] = [];
  const documentSource = chunk.original_file_name || chunk.doc_id;

  // Try each extraction function
  const motion = extractMotion(chunk.text, documentSource);
  if (motion && motion.confidence > 0.5) {
    events.push(motion);
  }

  const order = extractOrder(chunk.text, documentSource);
  if (order && order.confidence > 0.5) {
    events.push(order);
  }

  const deadline = extractDeadline(chunk.text, documentSource);
  if (deadline && deadline.confidence > 0.5) {
    events.push(deadline);
  }

  const hearing = extractHearing(chunk.text, documentSource);
  if (hearing && hearing.confidence > 0.5) {
    events.push(hearing);
  }

  return events;
}

/**
 * Build procedural timeline from multiple chunks
 */
export function buildProceduralTimeline(
  chunks: SearchResult[]
): ProceduralTimeline {
  const allEvents: ProceduralEvent[] = [];

  for (const chunk of chunks) {
    const events = extractProceduralEvents(chunk);
    allEvents.push(...events);
  }

  // Sort by date (most recent first)
  const sortedEvents = allEvents.sort((a, b) => {
    if (!a.date) return 1;
    if (!b.date) return -1;
    const dateA = new Date(a.date);
    const dateB = new Date(b.date);
    return dateB.getTime() - dateA.getTime();
  });

  // Identify pending motions
  const pendingMotions = sortedEvents
    .filter(e => e.eventType === 'motion' && (!e.outcome || e.outcome === 'pending'))
    .map(e => e.description);

  // Identify upcoming deadlines (future dates only)
  const now = new Date();
  const upcomingDeadlines = sortedEvents
    .filter(e => e.eventType === 'deadline' && e.date)
    .map(e => ({ date: e.date!, description: e.description }))
    .filter(d => {
      try {
        const deadlineDate = new Date(d.date);
        return deadlineDate >= now;
      } catch {
        return false;
      }
    })
    .slice(0, 5); // Top 5 upcoming deadlines

  // Determine current status
  let currentStatus = 'Status unknown';
  if (sortedEvents.length > 0) {
    const mostRecent = sortedEvents[0];
    currentStatus = `Most recent event: ${mostRecent.description}`;
  }

  logger.info(`Built procedural timeline: ${sortedEvents.length} events, ${pendingMotions.length} pending motions, ${upcomingDeadlines.length} upcoming deadlines`);

  return {
    events: sortedEvents,
    currentStatus,
    pendingMotions,
    upcomingDeadlines
  };
}

/**
 * Format procedural timeline as readable text
 */
export function formatProceduralTimeline(timeline: ProceduralTimeline): string {
  let output = '## PROCEDURAL TIMELINE\n\n';

  output += `**Current Status:** ${timeline.currentStatus}\n\n`;

  if (timeline.pendingMotions.length > 0) {
    output += `**Pending Motions:**\n`;
    for (const motion of timeline.pendingMotions) {
      output += `- ${motion}\n`;
    }
    output += '\n';
  }

  if (timeline.upcomingDeadlines.length > 0) {
    output += `**Upcoming Deadlines:**\n`;
    for (const deadline of timeline.upcomingDeadlines) {
      output += `- ${deadline.date}: ${deadline.description}\n`;
    }
    output += '\n';
  }

  output += `**Event History:**\n\n`;
  for (const event of timeline.events) {
    const dateStr = event.date || 'Date unknown';
    const confidenceStr = `(${(event.confidence * 100).toFixed(0)}% confidence)`;
    output += `**${dateStr}** - ${event.description} ${confidenceStr}\n`;
    output += `  Source: ${event.documentSource}\n\n`;
  }

  return output;
}

/**
 * Enhance slave response with procedural parsing
 */
export function enhanceSlaveWithProceduralParsing(
  query: string,
  slaveResponse: string,
  chunks: SearchResult[]
): string {
  // Check if query is procedural in nature
  const proceduralKeywords = [
    'motion', 'order', 'ruling', 'deadline', 'hearing', 'trial',
    'procedural', 'status', 'posture', 'pending'
  ];

  const isProceduralQuery = proceduralKeywords.some(keyword => 
    new RegExp(keyword, 'i').test(query)
  );

  if (!isProceduralQuery) {
    return slaveResponse;
  }

  // Build timeline
  const timeline = buildProceduralTimeline(chunks);

  if (timeline.events.length === 0) {
    return slaveResponse;
  }

  // Add timeline to response
  const enhancedResponse = slaveResponse + '\n\n--- ENHANCED WITH PROCEDURAL PARSING ---\n\n' + formatProceduralTimeline(timeline);

  return enhancedResponse;
}

/**
 * Detect if query needs procedural parsing
 */
export function needsProceduralParsing(query: string): boolean {
  const proceduralPatterns = [
    /procedural\s+(?:posture|status)/i,
    /(?:pending|filed|ruled)\s+motion/i,
    /(?:deadline|due.*date|hearing.*date)/i,
    /(?:order|ruling|decision).*on/i,
    /what.*(?:status|posture|stage)/i,
    /when.*(?:trial|hearing|deadline)/i,
  ];

  return proceduralPatterns.some(pattern => pattern.test(query));
}

