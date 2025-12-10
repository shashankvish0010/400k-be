# Gemini 2.x Integration - Sanity Check Plan

## Overview
This document outlines the validation plan for Gemini 2.x integration with prompt discipline, cost/latency tracking, and quality guardrails.

## Pre-Testing Setup

### 1. Environment Configuration
- Set `AI_TYPE=gemini` in environment variables
- Set `GEMINI_MODEL=gemini-2.0-flash-exp` (or `gemini-2.5-pro` for deep reasoning)
- Ensure `GEMINI_API_KEY` is configured
- Verify model context window limits are correct (1M for Flash, 2M for Pro)

### 2. Test Query Selection
Select queries that will trigger master-slave RAG:
- Complex structured queries with "all/every" and multiple fields
- Queries requiring cross-referencing across documents
- Queries with large context (100+ chunks)
- Queries that previously caused truncation issues

## Validation Tests

### Test 1: Truncation Prevention
**Objective**: Verify that responses are no longer truncated with Gemini's large context window.

**Test Query**: 
```
"Locate all purchase orders referencing screws or bolts with specification MS16995-10B and MS16995-20 and provide, for each PO number, the delivery date and total ordered quantity per part."
```

**Expected Results**:
- No truncation warnings in logs
- Complete response with all requested fields
- No "Response truncated due to max_tokens limit" errors

**Validation Points**:
- Check logs for truncation warnings
- Verify response completeness
- Confirm max_tokens calculation uses available input space

### Test 2: Prompt Compression
**Objective**: Verify aggregation context compression works when context is too large.

**Test Setup**:
- Use query with 6+ slaves and multiple iterations
- Monitor aggregation context size in logs

**Expected Results**:
- Compression logs appear when context exceeds limits
- Aggregation context tokens stay within 80% of model context window
- No data loss (all slave responses still represented)

**Validation Points**:
- Check for "Compressed aggregation context" log messages
- Verify compression ratio is reasonable (20-50% reduction)
- Confirm all slave IDs are still present in compressed context

### Test 3: Cost and Latency Tracking
**Objective**: Verify cost/latency logging works correctly.

**Expected Results**:
- Cost tracking logs appear for each aggregation call
- Latency measurements are recorded
- Cost estimates are reasonable for model used

**Validation Points**:
- Check logs for "💰 Master aggregation cost/latency" entries
- Verify cost calculations match model pricing
- Confirm latency is within acceptable ranges (<30s per aggregation)

### Test 4: Quality Stuck Detection
**Objective**: Verify system stops when quality is stuck (no improvement).

**Test Setup**:
- Use query that triggers multiple iterations
- Monitor quality history in logs

**Expected Results**:
- Quality history is tracked across iterations
- System stops if quality doesn't improve after 2 iterations
- Logs show "Quality appears stuck" warning

**Validation Points**:
- Check for quality history tracking in logs
- Verify stuck quality detection triggers correctly
- Confirm system stops gracefully when quality is stuck

### Test 5: Model Selection (AI_TYPE Respect)
**Objective**: Verify system uses Gemini when AI_TYPE=gemini, no auto-switching.

**Expected Results**:
- All LLM calls use Gemini model (no GPT/Claude fallback)
- No model switching logs
- Model name in responses matches configured Gemini model

**Validation Points**:
- Check logs for model used in each call
- Verify no "Switching to GPT-5.1" or similar messages
- Confirm model name in response matches GEMINI_MODEL env var

### Test 6: Large Context Handling
**Objective**: Verify Gemini handles large contexts (500k+ tokens) without issues.

**Test Query**:
```
"Do we have any quotation or pricing documents issued in mid-2021 for parts supplied to a Korean customer, including connectors, sleeves, and related components?"
```

**Expected Results**:
- Query processes successfully with large context
- No context window errors
- Response is complete and accurate

**Validation Points**:
- Check input token counts in logs
- Verify context fits within model limits
- Confirm response quality is maintained

## Success Criteria

### Must Pass (Critical)
1. ✅ No truncation errors with Gemini models
2. ✅ Prompt compression activates when needed
3. ✅ Cost/latency tracking logs appear
4. ✅ Quality stuck detection prevents infinite loops
5. ✅ Model selection respects AI_TYPE (no auto-switching)

### Should Pass (Important)
1. ⚠️ Response quality meets or exceeds previous results
2. ⚠️ Latency is acceptable (<60s for complex queries)
3. ⚠️ Cost is within budget expectations
4. ⚠️ All slave responses are included in final aggregation

### Nice to Have (Optional)
1. 📊 Compression reduces context by 20-50% when needed
2. 📊 Quality improves across iterations
3. 📊 Cost tracking helps identify optimization opportunities

## Monitoring During Tests

### Key Log Messages to Watch
- `📊 Master aggregation token limits:` - Token calculations
- `📦 Compressed aggregation context` - Compression activation
- `💰 Master aggregation cost/latency:` - Cost tracking
- `⚠️ Quality appears stuck` - Quality stuck detection
- `🔄 Retrying aggregation` - Retry logic
- `✅ Master-Slave RAG complete` - Completion status

### Metrics to Track
- Total iterations before completion
- Average cost per aggregation call
- Average latency per aggregation call
- Final quality confidence score
- Compression ratio (when compression is applied)
- Token usage (input vs output)

## Rollback Plan

If issues are detected:
1. Revert to previous model (set `AI_TYPE=gpt` or `AI_TYPE=claude`)
2. Disable compression (set `ENABLE_PROMPT_COMPRESSION=false`)
3. Review logs to identify root cause
4. Fix issues and re-test

## Post-Implementation Checklist

- [ ] All tests pass
- [ ] No truncation errors in production logs
- [ ] Cost tracking provides useful insights
- [ ] Quality stuck detection prevents infinite loops
- [ ] Documentation updated with new model options
- [ ] Team trained on new configuration options

