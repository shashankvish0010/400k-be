# Entity Enrichment During Ingestion

## Overview

Documents are now enriched with extracted legal entities during ingestion, before indexing to OpenSearch. This enables filtering and searching by:
- Judiciary (courts, judge names)
- Parties (plaintiff, defendant, petitioner, respondent)
- Dates
- Jurisdictions/Countries
- Case names
- Legal topics
- Case numbers

## Implementation

### 1. Entity Extraction Service

**File:** `backend/src/services/entityExtractionService.ts`

- Uses GPT-4o-mini for fast entity extraction
- Extracts 7 types of entities from document text
- Falls back to pattern-based extraction if LLM fails
- Optimized for speed (processes first 3000 chars)

**Entities Extracted:**
```typescript
{
  judiciary?: string[];      // "Supreme Court of India", "Judge Smith"
  parties?: string[];        // "John Doe", "State of California"
  dates?: string[];          // "2024-03-15", "15 January 2024"
  jurisdictions?: string[];  // "IN", "US", "UK"
  case_names?: string[];     // "John Doe v. State of California"
  topics?: string[];         // "contract law", "data privacy"
  case_numbers?: string[];   // "CRL 2024/123", "Case No. 456"
}
```

### 2. OpenSearch Index Mapping

**Updated:** `backend/src/services/searchService.ts`

Added entity fields to chunks index mapping:
```typescript
judiciary: { type: 'keyword' },
parties: { type: 'keyword' },
dates: { type: 'keyword' },
jurisdictions: { type: 'keyword' },
case_names: { type: 'text' },
topics: { type: 'keyword' },
case_numbers: { type: 'keyword' }
```

### 3. Integration Points

#### Page-Level Pipeline
**File:** `backend/src/services/pageChunkProcessor.ts`

Flow:
1. Extract text from PDF pages
2. **→ Extract entities** (new step)
3. Chunk text with legal structure
4. Generate embeddings
5. Index to OpenSearch with entities

#### Standard Ingestion Worker
**File:** `backend/src/workers/ingestionWorker.ts`

Flow:
1. Download from S3
2. Extract text
3. Chunk with legal structure
4. **→ Extract entities** (new step)
5. Generate embeddings
6. Index to OpenSearch with entities

## Usage

### During Indexing (Automatic)

Entities are automatically extracted and indexed for all documents:
```typescript
// Happens automatically in the pipeline
const entities = await extractEntitiesFromText(text);

await indexChunk({
  // ... other fields ...
  judiciary: entities.judiciary,
  parties: entities.parties,
  dates: entities.dates,
  // ... other entity fields ...
});
```

### During Search (Query Time)

Entities can be used for filtering:
```typescript
// Search for documents with specific parties
{
  "query": {
    "bool": {
      "must": [
        { "match": { "text": "contract dispute" }},
        { "terms": { "parties": ["John Doe", "ACME Corp"] }}
      ]
    }
  }
}

// Filter by jurisdiction
{
  "query": {
    "bool": {
      "filter": [
        { "term": { "jurisdictions": "IN" }}
      ]
    }
  }
}

// Filter by court
{
  "query": {
    "bool": {
      "filter": [
        { "term": { "judiciary": "Supreme Court of India" }}
      ]
    }
  }
}
```

## Performance

- **Entity Extraction:** ~100-200ms per document (using GPT-4o-mini)
- **Fallback:** Instant (pattern-based)
- **Batch Processing:** Supports concurrent extraction (5 at a time)

## Configuration

Optional environment variable:
```bash
# Skip entity extraction for very short text (default: 100 chars)
MIN_TEXT_LENGTH_FOR_ENTITIES=100
```

## Benefits

1. **Structured Search:** Filter by specific entities (parties, courts, dates)
2. **Query Optimization:** No need to extract entities at query time
3. **Better Relevance:** Semantic search + entity matching
4. **Analytics:** Aggregate by jurisdiction, topic, court, etc.
5. **Compliance:** Track which parties/jurisdictions are involved

## Monitoring

Check logs for extraction stats:
```
✅ Extracted entities for chunk 0:
   judiciary: 2
   parties: 3
   dates: 1
   jurisdictions: 1
   case_names: 1
   topics: 2
   case_numbers: 1
```

## Rollout

- ✅ Entity extraction service created
- ✅ OpenSearch mapping updated
- ✅ Page-level pipeline integration
- ✅ Standard ingestion worker integration
- ⏳ Existing documents: Will be enriched during reindexing

For existing 122k documents, entities will be extracted during the migration pipeline processing.

