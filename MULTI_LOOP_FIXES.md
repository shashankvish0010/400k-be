# Multi-Loop RAG Fixes - Duplicate Files & Result Expansion

## Issues Identified

### 1. **Duplicate Files in Response**
**Problem**: Multiple chunks from the same document were appearing as separate sources
- Root cause: No document-level deduplication when creating sources array
- Impact: User sees same document multiple times

**Fix Applied**:
- Added document-level deduplication in `aiChatController.ts` (line 218-229)
- Keep only best chunk per document (highest score)
- One source per unique document

### 2. **Multi-Loop Not Expanding Results**
**Problem**: Multi-loop was only categorizing results, not expanding the search
- Initial search found 14 documents
- Multi-loop just categorized those 14, didn't find more
- Loop 1 and Loop 2 only ran if < 5 results found

**Fix Applied**:
- Loop 1 now always runs (if QuerySpec has filters) to find exact matches
- Loop 2 now always runs to expand search and find related documents
- Increased search size to 100 for initial search (was 50)
- Loop 2 uses size 50 to get more expansion results

### 3. **documentMatches Using Old Results**
**Problem**: `documentMatches` was built from old search results, not multi-loop results
- This caused duplicates in the documentMatches array
- Not reflecting the deduplicated multi-loop results

**Fix Applied**:
- Rebuild `documentMatches` from deduplicated multi-loop results
- One entry per unique document
- Proper aggregation of chunks per document

## Changes Made

### File: `backend/src/Controllers/aiChatController.ts`

1. **Document Deduplication** (Lines 218-255):
   ```typescript
   // Deduplicate by doc_id - keep best chunk per document
   const docMap = new Map<string, typeof allResults[0]>();
   for (const result of allResults) {
     const docId = result.doc_id;
     if (!docId) continue;
     
     const existing = docMap.get(docId);
     if (!existing || (result.score ?? 0) > (existing.score ?? 0)) {
       docMap.set(docId, result);
     }
   }
   ```

2. **Rebuild documentMatches** (Lines 270-310):
   - Build from deduplicated uniqueResults
   - One entry per document
   - Proper aggregation

### File: `backend/src/services/multiLoopRagService.ts`

1. **Always Run Loops** (Lines 136-201):
   - Loop 1: Always runs if QuerySpec has filters (not just when < 5 results)
   - Loop 2: Always runs to expand search (not conditional)
   - Increased search sizes for better expansion

2. **Better Deduplication** (Lines 96-134):
   - Use Maps to track best chunk per document
   - Prevent same document in multiple categories
   - Keep highest scoring chunk per document

3. **Larger Initial Search** (Line 52):
   - Increased from 50 to 100 results for initial search
   - Allows more documents to be found and categorized

## Expected Improvements

### Before:
- 14 documents (some duplicates)
- Same documents in multiple categories
- No expansion beyond initial search

### After:
- **More unique documents** (Loop 1 + Loop 2 expansion)
- **No duplicates** (one source per document)
- **Better categorization** (exact/related/similar properly separated)
- **Expanded search** (Loop 2 finds related documents beyond initial search)

## Testing Your Query

For query: "find me all invoices, shipping documents, and purchase orders dated after March 22, 2022 from Seoul Standard"

**Expected Behavior**:
1. Loop 1: Finds exact matches (invoices/POs/shipping docs from Seoul Standard after March 22, 2022)
2. Loop 2: Expands to find related documents (other documents from Seoul Standard, similar dates, related document types)
3. Loop 3: Finds similar documents (broader semantic matches)

**Result**:
- More than 14 unique documents (if they exist)
- No duplicate files
- Properly categorized (exact/related/similar)
- One entry per document in sources and documentMatches

## Verification

Check the response for:
1. `multiLoopResults.exactMatches.length` - should be > 0
2. `multiLoopResults.relatedMatches.length` - should be > 0 (expansion)
3. `sources.length` - should equal unique documents (no duplicates)
4. `documentMatches.length` - should equal unique documents
5. All `doc_id` values in sources should be unique

