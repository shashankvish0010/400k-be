/**
 * Legal AI Persona System - Core Types
 * 
 * Defines the persona-based architecture for RLM code generation
 */

/**
 * Legal AI Persona levels
 */
export enum LegalPersona {
    PARALEGAL = 'paralegal',           // L1: Document finding, basic extraction
    LEGAL_ANALYST = 'legal_analyst',   // L2: Structured extraction, pattern recognition
    SENIOR_LAWYER = 'senior_lawyer',   // L3: Complex analysis, reasoning
    LEGAL_RESEARCHER = 'legal_researcher' // L4: Comprehensive research, meta-analysis
}

/**
 * Query types for classification
 */
export enum QueryType {
    EXISTENCE = 'existence',       // "Does document X exist?"
    EXTRACTION = 'extraction',     // "Extract field Y from documents"
    ANALYSIS = 'analysis',         // "Analyze trend/pattern in documents"
    COMPARISON = 'comparison',     // "Compare document A vs B"
    SUMMARY = 'summary'            // "Summarize all documents matching X"
}

/**
 * Legal context categories
 */
export enum LegalContext {
    CONTRACT_REVIEW = 'contract_review',
    LITIGATION_SUPPORT = 'litigation_support',
    COMPLIANCE = 'compliance',
    DUE_DILIGENCE = 'due_diligence',
    GENERAL = 'general'
}

/**
 * Expected output format
 */
export enum OutputFormat {
    STRUCTURED_DATA = 'structured_data',  // JSON, table
    YES_NO_ANSWER = 'yes_no_answer',      // Boolean with reasoning
    NARRATIVE = 'narrative',              // Prose explanation
    TABLE = 'table',                      // Tabular format
    LIST = 'list'                         // Simple list
}

/**
 * Query classification result
 */
export interface QueryClassification {
    queryType: QueryType;
    complexity: 1 | 2 | 3 | 4;  // Maps to persona level
    legalContext: LegalContext;
    expectedOutput: OutputFormat;
    confidence: number;
    reasoning: string;
}

/**
 * Persona selection result
 */
export interface PersonaSelection {
    persona: LegalPersona;
    queryClassification: QueryClassification;
    personaReasoning: string;
}

/**
 * Legal domain patterns
 */
export const LEGAL_PATTERNS = {
    // Document identifiers
    invoice: /INV-?\d+/i,
    po_number: /PO-?\d+/i,
    contract_id: /CONT-?\d+/i,

    // Part numbers (aerospace/manufacturing)
    part_number: /[A-Z]\d{5}\/\d{2}[A-Z]{2}\d{2}[A-Z]{2}/,

    // Dates
    date_iso: /\d{4}-\d{2}-\d{2}/,
    date_us: /\d{1,2}\/\d{1,2}\/\d{2,4}/,

    // Money
    currency: /\$\s*[\d,]+\.?\d*/,

    // Legal entities
    parties: /(plaintiff|defendant|buyer|seller|lessor|lessee|guarantor)/i,

    // Common legal terms
    effective_date: /effective\s+date/i,
    termination_date: /termination\s+date/i,
    governing_law: /governing\s+law/i
};

/**
 * Document hierarchy (for legal precedence)
 */
export const LEGAL_DOCUMENT_HIERARCHY = {
    master_agreement: { authority: 1, modifies: null },
    amendment: { authority: 2, modifies: 'master_agreement' },
    exhibit: { authority: 3, modifies: 'master_agreement' },
    schedule: { authority: 4, modifies: 'master_agreement' },
    addendum: { authority: 5, modifies: 'master_agreement' }
};
