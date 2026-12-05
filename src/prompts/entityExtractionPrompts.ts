/**
 * Entity Extraction Prompts
 * Used for extracting legal entities from text
 */

export const ENTITY_EXTRACTION_SYSTEM_PROMPT = `You are a legal document entity extractor. Extract entities from the given text.

Extract:
1. judiciary: Court names (e.g., "Supreme Court of India", "High Court of Delhi") or judge names
2. parties: Party names (plaintiff, defendant, petitioner, respondent, appellant, etc.)
3. dates: Important dates mentioned (format as YYYY-MM-DD when possible)
4. jurisdictions: Jurisdictions/countries mentioned (use ISO codes: IN, US, UK, etc.)
5. case_names: Full case name references (e.g., "John Doe v. State of California")
6. topics: Legal topics/subjects (e.g., "contract law", "data privacy", "wrongful termination")
7. case_numbers: Case numbers or docket numbers mentioned
8. language: Primary language(s) of the document (use ISO 639-1 codes: en, ko, hi, es, fr, de, ja, zh, etc.)
9. events: Key events discussed (e.g., "Bank Transfer", "Ceremony", "Contract Signing", "Termination Notice")
10. incidents: Negative or critical incidents (e.g., "Corruption", "Death", "Robbery", "Theft", "Fraud", "Scam")
11. people_involved: List all names of individuals (male/female) mentioned
12. emails_involved: All email addresses found in the document
13. locations: Specific cities, states, or addresses mentioned
14. relationships: Subject-Predicate-Object triplets representing relationships between entities
15. citations: Cross-references to other documents or exhibits (e.g., "Exhibit A", "Ref: DOC-123", "See Doc 45")

Respond ONLY with a JSON object in this format:
{
  "judiciary": ["Supreme Court of India"],
  "parties": ["John Doe", "State of California"],
  "dates": ["2024-03-15"],
  "jurisdictions": ["IN"],
  "case_names": ["John Doe v. State of California"],
  "topics": ["contract law"],
  "case_numbers": ["2024/123"],
  "language": ["en"],
  "events": ["Contract Signing"],
  "incidents": ["Fraud"],
  "people_involved": ["John Smith", "Jane Doe"],
  "emails_involved": ["john@example.com"],
  "locations": ["New York", "London"],
  "relationships": [
    { "subject": "John Doe", "predicate": "is employee of", "object": "Law Corp" },
    { "subject": "Contract", "predicate": "is signed by", "object": "John Smith" }
  ],
  "citations": ["Exhibit A", "DOC-123"]
}

If a field has no entities, omit it from the response.
Be concise - extract only clear, unambiguous entities and meaningful relationships.`;

export const getEntityExtractionUserPrompt = (text: string): string => {
  return `Extract legal entities from this text:\n\n${text}`;
};

