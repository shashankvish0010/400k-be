# 🚀 Quick Start: New Enhancements

**Just want to start using it? Follow these steps!**

---

## ⚡ 30-Second Setup

### 1. Restart Your Server
```bash
npm run dev
```

That's it! No configuration needed. All modules auto-activate based on query patterns.

---

## 🎯 Try These Queries Immediately

### Test 1: Case Overview (Legal Synthesis)
```
POST /api/chat

{
  "query": "Summarize the key facts and claims in this matter"
}
```

**What to expect:**
- Structured case overview with parties, claims, defenses
- Document citations for every fact
- Risk assessment section

---

### Test 2: Timeline (Temporal Reasoning)
```
POST /api/chat

{
  "query": "Create a timeline of all events between January 2020 and December 2020"
}
```

**What to expect:**
- Chronological event list
- Causal chains (X led to Y)
- Event sequences grouped by type
- Temporal gaps flagged

---

### Test 3: Person Search (Relationship Graph)
```
POST /api/chat

{
  "query": "Who is Roy Yim and what was his role at Airtech?"
}
```

**What to expect:**
- Entity profile (name, type, roles)
- Relationship map (employment, ownership, etc.)
- Network visualization (text-based)

---

### Test 4: Contract Clause (Template Matching)
```
POST /api/chat

{
  "query": "Find the termination clause in the supply agreement"
}
```

**What to expect:**
- Extracted clause text
- Structured fields (notice period, grounds, etc.)
- Confidence score

---

### Test 5: Discovery Status (Compliance Tracker)
```
POST /api/chat

{
  "query": "What discovery requests are outstanding or overdue?"
}
```

**What to expect:**
- Compliance report (% responded)
- Outstanding/overdue requests list
- Upcoming deadlines
- Recommendations

---

## 📊 How to Tell It's Working

### Check Logs

Look for these messages in your server logs:

```
✨ Slave 1 response enhanced with specialized modules
🔧 Applying contract template matching...
🔧 Applying temporal reasoning...
🔧 Applying relationship analysis...
🔧 Applying procedural parsing...
🔧 Applying discovery tracking...
```

If you see these, **the enhancements are working!** ✅

---

## 🎛️ Configuration (Optional)

### Default Settings (No Config Needed)

All modules are enabled by default and activate automatically based on query patterns.

### Fine-Tuning (Advanced)

Want to adjust module behavior? Edit these files:

| Module | File | Line |
|--------|------|------|
| Contract Templates | `contractTemplateMatching.ts` | Line 50-200 (patterns) |
| Temporal Reasoning | `temporalReasoningModule.ts` | Line 70-100 (event types) |
| Relationship Graph | `relationshipGraphModule.ts` | Line 100-180 (relationship types) |
| Discovery Tracker | `discoveryComplianceTracker.ts` | Line 80-120 (request types) |

---

## 🐛 Troubleshooting

### Issue: "No enhancement messages in logs"

**Cause:** Query might not match detection patterns.

**Fix:** Try more explicit queries:
- ❌ "Tell me about the case" → Too vague
- ✅ "Summarize the case" → Clear synthesis query

---

### Issue: "Response is slow (>20 seconds)"

**Cause:** Multiple enhancements running on large chunk sets.

**Fix:** 
1. Check how many chunks are being processed (should be 100-200)
2. Consider using faster Gemini model (`GEMINI_MODEL=gemini-2.0-flash`)

---

### Issue: "Enhancement errors in logs"

**Cause:** Module encountered unexpected data format.

**Fix:** 
- Don't worry! System falls back to original response gracefully.
- Check specific error message for details.
- If persistent, file an issue with query + error.

---

## 📈 Expected Response Times

| Query Type | Time | Enhancement |
|------------|------|-------------|
| Simple retrieval | 8-10s | None |
| Case overview | 12-15s | Legal Synthesis |
| Timeline | 13-16s | Temporal Reasoning |
| Person search | 12-14s | Relationship Graph |
| Contract clause | 11-13s | Template Matching |
| Discovery status | 14-17s | Discovery Tracker |

**All under 20s!** ⚡

---

## 🎯 What Queries Trigger Which Modules?

### Legal Synthesis
Keywords: `"summarize"`, `"overview"`, `"case about"`, `"key facts"`, `"claims"`

### Legal Arguments
Keywords: `"evidence"`, `"argument"`, `"prove"`, `"support"`

### Contract Templates
Keywords: `"clause"`, `"contract"`, `"agreement"`, `"terms"`

### Procedural Parser
Keywords: `"motion"`, `"order"`, `"ruling"`, `"deadline"`, `"procedural"`

### Temporal Reasoning
Keywords: `"timeline"`, `"when"`, `"sequence"`, `"chronolog"`, `"before"`, `"after"`

### Relationship Graph
Keywords: `"who"`, `"person"`, `"relationship"`, `"work for"`, `"employed"`, `"role"`

### Discovery Tracker
Keywords: `"discovery"`, `"interrogator"`, `"rfp"`, `"rfa"`, `"compliance"`

---

## 🎉 Success Checklist

After running your first queries, verify:

- [ ] Responses include specialized sections (timeline, relationships, etc.)
- [ ] Logs show "🔧 Applying..." messages
- [ ] Response times are under 20s
- [ ] Quality is noticeably better than before

**All checked?** 🎉 **You're good to go!**

---

## 📚 Learn More

- **Detailed Documentation:** `OPTION_3_COMPLETE.md`
- **Implementation Guide:** `IMPLEMENTATION_COMPLETE.md`
- **Tier 1 Details:** `TIER_1_COMPLETE.md`

---

## 🚀 Production Deployment

**Ready for production?** Just deploy as usual:

```bash
# Build
npm run build

# Deploy to production
pm2 start dist/index.js --name lawfirm-api
```

**No special configuration needed!** The enhancements work in production exactly as they do in development.

---

**🎯 That's it! You're all set to use your new attorney-grade RAG system!**

**Happy querying!** ⚖️

