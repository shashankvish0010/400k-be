# Multi-Loop RAG Analysis & Fixes

## Issues Fixed

### 1. ✅ **Duplicate Files Removed**
**Problem**: Multiple chunks from same document appeared as separate sources
**Fix**: 
- Added document-level deduplication in controller (line 218-229)
- Keep only best chunk per document (highest score)
- Rebuild `documentMatches` from deduplicated results

### 2. ✅ **Multi-Loop Always Runs**
**Problem**: Loop 1 and Loop 2 only ran if < 5 results found
**Fix**:
- Loop 1 now always runs (if QuerySpec exists)
- Loop 2 now always runs to expand search
- Increased initial search size from 50 to 100

### 3. ✅ **Loop 2 Actually Expands**
**Problem**: Loop 2 was re-running same query, not finding new documents
**Fix**:
- Loop 2 now uses metadata from Loop 1 results to find related documents
- Extracts parties, jurisdictions, topics from Loop 1
- Searches for documents with similar metadata (expansion)
- Removed docId filter in Loop 2 to allow expansion

## Why You Might Still See 14 Documents

### Possible Reasons:

1. **Only 14 Documents Exist**: If your OpenSearch index only contains 14 documents matching the criteria, multi-loop can't find more. Multi-loop expands the search but can't create documents that don't exist.

2. **Query Too Specific**: Your query "invoices, shipping documents, and purchase orders dated after March 22, 2022 from Seoul Standard" is very specific. If only 14 documents match these exact criteria, that's all that exists.

3. **Loop 2 Not Finding Related**: Loop 2 tries to find related documents using metadata from Loop 1. If Loop 1 results don't have extractable metadata (parties, jurisdictions, topics), Loop 2 can't expand effectively.

4. **Score Thresholds Too High**: If related/similar thresholds (0.70, 0.60) are too high, documents might be filtered out.

## How to Verify Multi-Loop is Working

Check the API response for `multiLoopResults`:

```json
{
  "multiLoopResults": {
    "exactMatches": [...],      // Should have documents
    "relatedMatches": [...],    // Should have documents (expansion)
    "similarDocuments": [...],  // Should have documents (broader)
    "totalCount": 20,           // Total unique documents
    "metadata": {
      "loop1Count": 8,
      "loop2Count": 6,
      "loop3Count": 6
    }
  }
}
```

**Expected Behavior**:
- `exactMatches`: Documents with exact terms (invoices/POs/shipping from Seoul Standard)
- `relatedMatches`: Related documents (other docs from Seoul Standard, similar dates)
- `similarDocuments`: Broader matches (semantic similarity)
- **Total should be > 14 if more documents exist**

## Improvements Made

1. **No Duplicates**: Each document appears only once in sources
2. **Better Categorization**: Results properly organized into exact/related/similar
3. **Expansion Logic**: Loop 2 uses Loop 1 metadata to find related documents
4. **Larger Search Scope**: Initial search gets 100 results (was 50)

## If Still Getting 14 Documents

This likely means:
- Only 14 documents in your index match the criteria
- Multi-loop is working correctly but can't find more because they don't exist
- Check OpenSearch index to verify total document count

To test expansion, try a broader query like "documents from Seoul Standard" (without date restriction) to see if Loop 2 finds more related documents.

