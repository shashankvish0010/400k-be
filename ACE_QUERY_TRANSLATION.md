# ACE Query Translation

## Overview

The ACE Query Translation feature automatically translates English queries to Korean before performing document retrieval in the ACE strategy. This ensures that English queries can successfully find documents written in Korean.

## Problem Solved

When users ask queries in English about documents that are primarily in Korean, the system would fail to find relevant documents due to language mismatch in embeddings. This feature solves that by:

1. **Detecting query language** automatically
2. **Translating English queries to Korean** before generating embeddings
3. **Preserving technical terms** (part numbers, PO numbers, specifications)
4. **Using Korean embeddings** for better matching with Korean documents

## How It Works

### 1. Language Detection
When ACE strategy is used, the system detects if the query is in English.

### 2. Query Translation
- If the query is in **English**, it's **translated to Korean**
- Technical terms (part numbers like "MS16995-10B", PO numbers, etc.) are preserved exactly
- Appropriate Korean business/legal terminology is used

### 3. Embedding Generation
- Korean-translated queries generate Korean embeddings
- These embeddings match better with Korean document embeddings
- Better semantic matching results

### 4. Query Transformation (Entity Extraction)
- Each sub-question is transformed to extract structured entities
- Extracts: parties, dates, part numbers, specifications, topics, etc.
- Creates QuerySpec for structured filtering

### 5. Document Retrieval
- Search is performed using Korean embeddings
- **Structured filtering** is applied using QuerySpec (date ranges, party matching, etc.)
- Results are more precise due to entity-based filtering
- Results are returned as normal

## Example

**English Query:**
```
Locate all purchase orders referencing screws or bolts with specification MS16995-10B or MS16995-20 and provide, for each PO number, the delivery date and total ordered quantity per part.
```

**Processing Steps:**

1. **Translation to Korean:**
   ```
   MS16995-10B 또는 MS16995-20 규격의 나사 또는 볼트를 포함한 모든 구매주문서(PO)를 조회하고, 각 PO 번호별로 해당 품목의 납기일과 총 주문 수량을 제시하시오.
   ```

2. **Query Transformation (Entity Extraction):**
   - Extracts part numbers: `["MS16995-10B", "MS16995-20"]`
   - Extracts document type: `["purchase_order"]`
   - Extracts intent: `TOPIC_SEARCH` or `SPECIFIC_CASE_LOOKUP`

3. **Structured Filtering:**
   - Filters documents by part numbers
   - Filters by document type (purchase orders)
   - Applies semantic search with extracted entities

The Korean translation + entity extraction ensures both semantic matching and precise filtering, resulting in better document retrieval.

## Configuration

### Enable the Feature

Add to your `.env` file:
```env
ENABLE_ACE_QUERY_TRANSLATION=true
```

### Disable the Feature

Set to `false` or remove the variable:
```env
ENABLE_ACE_QUERY_TRANSLATION=false
```

## Implementation Details

### Files Modified

1. **`backend/src/services/aceStrategyService.ts`**
   - Added `translateQueryIfNeeded()` function
   - Modified `aceRetrieve()` to translate queries before generating embeddings
   - Integrated language detection and translation
   - **Enhanced**: Added query transformation to extract entities from sub-queries
   - **Enhanced**: Sub-queries now use QuerySpec for structured filtering (date ranges, parties, etc.)

### Key Features

- **Preserves Technical Terms**: Part numbers, specifications, and identifiers are kept exactly as-is
- **Domain-Aware Translation**: Uses appropriate legal/business terminology in Korean
- **Entity Extraction**: Sub-queries are transformed to extract entities (parties, dates, part numbers)
- **Structured Filtering**: Uses QuerySpec for precise filtering (date ranges, party matching, etc.)
- **Automatic**: Works transparently when ACE strategy is used
- **Fallback Support**: If translation or transformation fails, uses original query
- **Backward Compatible**: Can be enabled/disabled via feature flag

### Technical Terms Preserved

The system specifically preserves:
- Part numbers (e.g., "MS16995-10B", "MS16995-20")
- Document identifiers (e.g., "PO2205000065")
- Specifications and technical codes
- Entity names and proper nouns

### Domain Terminology

The system uses appropriate terminology for:
- **Purchase Orders**: "purchase order" / "PO" → "구매주문서" / "PO"
- **Delivery Dates**: "delivery date" → "납기일"
- **Quantities**: "ordered quantity" → "주문 수량"
- **Invoices**: "invoice" → "인보이스"
- **Receipts**: "receipt" → "영수증"

## When ACE Strategy is Used

ACE strategy is automatically used as a fallback when:
- Task-based RAG finds no context or low quality results
- The system determines ACE would be more effective
- Parallel retrieval is executed (ACE runs alongside primary strategy)

## Performance Considerations

- **Additional LLM Calls**: 
  - One LLM call per query for translation (only for English queries)
  - One LLM call per sub-question for entity extraction (query transformation)
- **Language Detection**: Fast, adds minimal overhead
- **Translation Quality**: Uses temperature 0.1 for accurate translations
- **Entity Extraction**: Uses query transformation to extract structured entities
- **Caching**: Embeddings are cached to reduce redundant API calls
- **Parallel Processing**: All transformations happen in parallel for efficiency

## Usage

The feature is automatically used when:
1. `ENABLE_ACE_QUERY_TRANSLATION=true` is set
2. ACE strategy is invoked (automatic fallback or parallel retrieval)
3. A query in English is detected

No code changes are required - the feature works transparently once enabled.

## Testing

To test the feature:

1. **Enable the feature** in `.env`
2. **Ask a query in English** about documents that might be in Korean
3. **Verify** that relevant documents are found
4. **Check logs** for "🌐 Translating English query to Korean" message

## Troubleshooting

### Feature Not Working

1. Check that `ENABLE_ACE_QUERY_TRANSLATION=true` is set
2. Verify that ACE strategy is being used (check logs)
3. Check logs for errors in translation

### Poor Translation Quality

- The system uses temperature 0.1 for accurate translations
- Technical terms are explicitly preserved in the prompt
- If issues persist, check the AI model being used

### Performance Issues

- Translation only happens once per query
- Check if embedding caching is working
- Monitor LLM API response times

## Comparison with Multi-Query Approach

This approach is simpler and more efficient than multi-query expansion:
- **Single translation** instead of multiple variations
- **Lower latency** (one translation call vs multiple)
- **Better precision** (direct translation vs variations)
- **Easier to maintain** (single code path)

## Future Enhancements

Potential improvements:
- Support for additional languages (Japanese, Chinese, etc.)
- Bidirectional translation (Korean → English)
- Translation quality scoring
- Adaptive language detection based on document corpus

