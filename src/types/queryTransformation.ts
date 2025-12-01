/**
 * Query Transformation Types
 * 
 * Defines the structure for transforming natural language queries
 * into structured QuerySpec objects for reliable search/RAG execution.
 */

export type QueryIntent = 
  | 'SPECIFIC_CASE_LOOKUP'
  | 'COUNTRY_CASES'
  | 'TOPIC_SEARCH'
  | 'MATTER_SUMMARY'
  | 'SIMILAR_CASES'
  | 'GENERAL_QA';

export interface QuerySpec {
  intent: QueryIntent;
  query_text: string; // Original user text (not refined)
  parties?: string[]; // Extracted party names
  case_names?: string[]; // Explicit case names
  jurisdictions?: string[]; // Jurisdiction codes (e.g., "IN", "KR", "US")
  countries?: string[]; // Country names (e.g., "India", "South Korea")
  topics?: string[]; // Legal topics (e.g., "data privacy", "wrongful termination")
  doc_refs?: string[]; // Document IDs from context (e.g., "MATTER_123", "DOC_456")
  date_range?: {
    from_year?: number;
    to_year?: number;
    from_date?: string; // ISO date string (YYYY-MM-DD) for specific dates
    to_date?: string;   // ISO date string (YYYY-MM-DD) for specific dates
  };
  filters?: {
    must_have_full_text?: boolean;
    languages?: string[]; // e.g., ["en", "ko"]
    doc_types?: string[]; // e.g., ["case_law", "order", "pleading"]
    file_extensions?: string[]; // e.g., ["jpg", "png", "pdf"] - for filtering by file type
  };
  similar_to_doc_id?: string | null; // For SIMILAR_CASES intent
  limit?: number; // Result limit (default: 30)
  confidence: number; // 0-1 confidence score
  notes?: string; // Optional free-form explanation for debugging
  // Enhanced routing fields
  routing_decision?: {
    needsRAG: boolean;
    needsWeb: boolean;
    useMemory: boolean;
    confidence: number;
    reasoning: string;
  };
  memory_references?: string[]; // Document IDs from previous searches
  filter_instructions?: string; // For follow-up queries (e.g., "filter court orders")
  // Task planning fields
  taskType?: import('./taskPlanning').TaskType; // Task type classification
  retrievalStrategy?: import('./taskPlanning').RetrievalStrategy; // Selected retrieval strategy
  followupOn?: string; // Reference to previous query ID/spec
  mustHaveEntities?: string[]; // For relationship queries (entity co-occurrence)
  activeTask?: import('./taskPlanning').TaskPlan; // Current active task for stateful refinements
}

export interface ConversationContext {
  recentMessages?: Array<{
    type: 'user' | 'assistant';
    content: string;
    createdAt?: Date;
  }>;
  attachedDocuments?: Array<{
    docId: string;
    docName: string;
    s3Key: string;
    uploadedAt: string;
  }>;
  activeDocuments?: Array<{
    docId: string;
    docName: string;
    s3Key: string;
    uploadedAt: string;
  }>;
}

export interface QueryTransformationLog {
  timestamp: Date;
  raw_query: string;
  conversation_context: ConversationContext;
  query_spec: QuerySpec;
  retrieval_outcome?: {
    results_count: number;
    top_score?: number;
    top_doc_ids?: string[];
    top_doc_names?: string[];
  };
}

/**
 * Legal topic categories for entity extraction
 */
export const LEGAL_TOPICS = [
  'intellectual property',
  'IP',
  'patent',
  'trademark',
  'copyright',
  'employment',
  'labor',
  'non-compete',
  'data protection',
  'privacy',
  'GDPR',
  'contract',
  'agreement',
  'arbitration',
  'litigation',
  'dispute resolution',
  'corporate',
  'merger',
  'acquisition',
  'tax',
  'regulatory',
  'compliance',
  'securities',
  'real estate',
  'property',
] as const;

export type LegalTopic = typeof LEGAL_TOPICS[number];

/**
 * Common jurisdiction keywords
 */
export const JURISDICTION_KEYWORDS = [
  // Countries
  'india', 'indian',
  'usa', 'united states', 'us', 'american',
  'uk', 'united kingdom', 'british', 'england', 'scotland',
  'korea', 'korean', 'south korea',
  'japan', 'japanese',
  'china', 'chinese',
  'singapore', 'singaporean',
  'australia', 'australian',
  'canada', 'canadian',
  'germany', 'german',
  'france', 'french',
  // Courts
  'supreme court',
  'high court',
  'district court',
  'federal court',
  'appellate court',
  'court of appeals',
] as const;

