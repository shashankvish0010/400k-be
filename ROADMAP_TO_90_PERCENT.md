# Roadmap to 90%+ Accuracy Across ALL Query Categories
## From Good (85%) to Excellent (93%+)

**Current State:** 85% weighted average across 10 categories  
**Target State:** 93%+ average (90%+ in all categories)  
**Timeline:** 6-8 weeks for full implementation

---

## 📊 Current State vs Target

| Category | Current | Target | Gap | Priority |
|----------|---------|--------|-----|----------|
| 2. Document Retrieval | 97% | 98% | -1% | ✅ Polish only |
| 7. Damages / Numbers | 93% | 95% | -2% | ✅ Polish only |
| 10. QA / Sanity Checks | 93% | 95% | -2% | ✅ Polish only |
| 5. Contract / Clauses | 85% | 92% | -7% | 🟡 Templates |
| 1. Case Overview | 80% | 90% | -10% | 🟡 Prompts |
| 8. Legal Arguments | 80% | 90% | -10% | 🟡 Prompts |
| 9. Procedural Posture | 80% | 90% | -10% | 🟡 Parser |
| 4. Witness / Person | 84% | 92% | -8% | 🟠 Phase 2B |
| 3. Timeline / Chronology | 80% | 90% | -10% | 🟠 Phase 2A |
| 6. Discovery Tracking | 75% | 90% | -15% | 🔴 Custom |

---

## 🎯 Implementation Strategy (ROI-Optimized)

### **Tier 1: Quick Wins (1-2 weeks, +5-8% average)**
Low effort, high impact - mostly prompt engineering

### **Tier 2: Moderate Effort (3-4 weeks, +3-5% average)**
Phase 2 modules - reusable components

### **Tier 3: Heavy Lift (5-8 weeks, +2-3% average)**
Custom domain logic - high effort, targeted impact

---

## 🚀 TIER 1: Quick Wins (Weeks 1-2)

### **Enhancement 1: Legal Synthesis Prompts** 📝
**Target:** Category 1 (Case Overview) - 80% → 90%  
**Effort:** 3 days  
**Impact:** Immediate

#### Implementation

```typescript
// src/prompts/legalSynthesisPrompts.ts

export const LEGAL_SYNTHESIS_SYSTEM_PROMPT = `You are a SENIOR LITIGATION ATTORNEY with 15 years of experience.

Your role: Synthesize complex case information into clear, actionable summaries for partners and clients.

Key principles:
1. NEUTRAL TONE: No advocacy, just facts from documents
2. COMPREHENSIVE: Cover all key aspects (parties, claims, defenses, relief, risks)
3. STRUCTURED: Use clear sections with headers
4. DOCUMENT-GROUNDED: Every fact must cite a document
5. ATTORNEY-FRIENDLY: Use legal terminology correctly

When analyzing case documents:
- Identify CAUSES OF ACTION with factual basis
- Extract DEFENSES raised by defendants
- Determine RELIEF SOUGHT with specificity
- Assess PROCEDURAL POSTURE objectively
- Flag RISKS based on documents (not speculation)`;

export function buildCaseOverviewPrompt(
  query: string,
  aggregatedFindings: string,
  querySpec?: QuerySpec
): string {
  return `${LEGAL_SYNTHESIS_SYSTEM_PROMPT}

USER REQUEST: ${query}

FINDINGS FROM DOCUMENT REVIEW:
${aggregatedFindings}

YOUR TASK:
Synthesize a comprehensive case overview addressing the user's request.

Required Structure:
1. **Parties & Procedural Posture**
   - Who are the parties? (Plaintiff(s), Defendant(s), Third Parties)
   - Current procedural posture (e.g., "Motion to Dismiss pending", "Discovery ongoing")
   - Key dates (filing, amendments, hearings)

2. **Claims & Causes of Action**
   - List each cause of action asserted
   - Brief factual basis for each claim (2-3 sentences)
   - Relief sought per claim

3. **Defenses Raised**
   - What defenses have defendants raised?
   - Factual/legal basis for each defense
   - Procedural defenses vs. merits defenses

4. **Key Facts & Evidence**
   - Material facts undisputed
   - Material facts in dispute
   - Key evidence mentioned in documents

5. **Risks & Exposure** (if requested)
   - Based ONLY on documents (not speculation)
   - Cite specific documents showing risk factors

Format: Use clear headers, bullet points, and **bold** for emphasis.
Citations: Use (Doc: [filename], Page: [X]) format.

CRITICAL: This is for an attorney who will use it in court/client communications.
Zero tolerance for speculation, hallucination, or advocacy.`;
}
```

**Usage in Master Aggregation:**

```typescript
// masterSlaveRagService.ts - buildMasterAggregationPrompt()
if (querySpec?.intent === 'MATTER_SUMMARY' || /summarize|overview|summary/i.test(query)) {
  // Use legal synthesis prompt instead of generic aggregation
  return buildCaseOverviewPrompt(query, aggregationContext, querySpec);
}
```

**Expected Improvement:** 80% → 90% (+10 points)

---

### **Enhancement 2: Legal Argument Evidence Prompts** 📝
**Target:** Category 8 (Legal Arguments) - 80% → 90%  
**Effort:** 3 days  
**Impact:** Immediate

#### Implementation

```typescript
// src/prompts/legalArgumentPrompts.ts

export const LEGAL_ARGUMENT_SYSTEM_PROMPT = `You are a LITIGATION ATTORNEY gathering evidence for legal arguments.

Your role: Extract ONLY document-based facts that support or undermine specific legal positions.

Key principles:
1. DOCUMENT-GROUNDED: Every fact must cite a specific document
2. EVIDENTIARY STANDARD: Would this fact be admissible? Is it from a reliable source?
3. ORGANIZED: Group facts by legal element or argument component
4. CITATIONS: Include document name, date, page number for EVERY fact
5. COUNTER-EVIDENCE: Also note any contradictory evidence found

Legal reasoning framework:
- For each argument, identify ELEMENTS to prove
- For each element, gather SUPPORTING FACTS from documents
- For each fact, provide CITATION and RELEVANCE explanation
- Note any CONTRARY EVIDENCE or GAPS in proof`;

export function buildArgumentEvidencePrompt(
  query: string,
  slaveFindings: string,
  querySpec?: QuerySpec
): string {
  // Extract the legal argument/position from query
  const argumentMatch = query.match(/argument|evidence.*support|position|defense/i);
  
  return `${LEGAL_ARGUMENT_SYSTEM_PROMPT}

LEGAL POSITION TO SUPPORT: ${query}

DOCUMENT REVIEW FINDINGS:
${slaveFindings}

YOUR TASK:
Extract and organize evidence that supports (or undermines) this legal position.

Required Structure:

1. **Legal Elements** (if applicable)
   - What elements must be proven?
   - What legal standard applies?

2. **Supporting Evidence**
   For each fact:
   - **Fact:** [concise statement of fact]
   - **Source:** [Document name, Date, Page/Section]
   - **Relevance:** [Why this fact supports the argument - 1 sentence]
   - **Strength:** [Direct evidence | Circumstantial | Weak]

3. **Contrary Evidence** (if any)
   - Facts that undermine the position
   - Same citation format as above

4. **Gaps in Proof**
   - What elements lack supporting evidence?
   - What additional documents would help?

5. **Evidentiary Issues**
   - Any hearsay concerns?
   - Any authentication issues?
   - Credibility concerns?

Format: Bullet points with citations in format: (Doc: [name], Date: [date], p.[X])

CRITICAL: Attorney will use this to draft a brief or argue in court.
Every fact must be provable from the cited document.`;
}
```

**Slave-Level Enhancement:**

```typescript
// masterSlaveRagService.ts - buildSlavePrompt()
if (/evidence.*support|argument|position/i.test(query)) {
  additionalInstructions.push(`
🎯 LEGAL ARGUMENT MODE:
- You are gathering evidence for a legal argument
- For EACH relevant fact you find:
  → State the fact clearly and concisely
  → Cite the specific document (name, date, page)
  → Explain WHY this fact supports the argument (legal element it proves)
- CRITICAL: Also note any CONTRARY evidence (facts that undermine the argument)
- If a fact is ambiguous or weak, flag it
- Use format: "FACT: [statement] | SOURCE: [doc, p.X] | RELEVANCE: [why it matters]"`);
}
```

**Expected Improvement:** 80% → 90% (+10 points)

---

### **Enhancement 3: Structured Contract Template Matching** 🔧
**Target:** Category 5 (Contract/Clauses) - 85% → 92%  
**Effort:** 4 days  
**Impact:** High for contract queries

#### Implementation

```typescript
// src/utils/contractTemplateMatching.ts

export interface ContractTemplate {
  name: string;
  clauses: Record<string, ClausePattern>;
}

export interface ClausePattern {
  name: string;
  keywords: string[];
  startPatterns: RegExp[];
  endPatterns: RegExp[];
  extractors: Array<{
    field: string;
    pattern: RegExp;
  }>;
}

export const CONTRACT_TEMPLATES: Record<string, ContractTemplate> = {
  'supply_agreement': {
    name: 'Supply Agreement',
    clauses: {
      'termination': {
        name: 'Termination Clause',
        keywords: ['termination', 'terminate', 'cancellation', 'end agreement'],
        startPatterns: [
          /(?:TERMINATION|Termination|CANCELLATION)/i,
          /(?:This Agreement (?:may be|shall be) terminated)/i,
          /(?:Either party may terminate)/i
        ],
        endPatterns: [
          /(?:^\d+\.\d+|\n\n|Article \d+|Section \d+)/,
          /(?:^[A-Z\s]+:)/  // Next clause header
        ],
        extractors: [
          { field: 'notice_period', pattern: /(\d+)\s*days?\s*(?:notice|written notice)/i },
          { field: 'grounds', pattern: /(?:for|upon|in the event of)\s+(.+?)(?:\.|;|\n)/i }
        ]
      },
      'payment_terms': {
        name: 'Payment Terms',
        keywords: ['payment', 'invoice', 'due', 'net', 'payable'],
        startPatterns: [
          /(?:PAYMENT TERMS|Payment Terms|INVOICING)/i,
          /(?:Payment shall be)/i,
          /(?:Invoices? (?:shall be|are) due)/i
        ],
        endPatterns: [
          /(?:^\d+\.\d+|\n\n|Article \d+|Section \d+)/
        ],
        extractors: [
          { field: 'payment_due', pattern: /(?:net|within)\s+(\d+)\s*days/i },
          { field: 'late_fee', pattern: /(?:late fee|interest|penalty).*?(\d+(?:\.\d+)?)\s*%/i },
          { field: 'currency', pattern: /\b(USD|EUR|GBP|JPY|KRW|CNY)\b/i }
        ]
      },
      'indemnification': {
        name: 'Indemnification Clause',
        keywords: ['indemnify', 'indemnification', 'hold harmless', 'defend'],
        startPatterns: [
          /(?:INDEMNIFICATION|Indemnification|HOLD HARMLESS)/i,
          /(?:\w+ shall indemnify)/i
        ],
        endPatterns: [
          /(?:^\d+\.\d+|\n\n)/
        ],
        extractors: [
          { field: 'indemnifying_party', pattern: /^(\w+(?: \w+){0,3})\s+shall indemnify/i },
          { field: 'scope', pattern: /against\s+(.+?)(?:\.|;|\n)/i }
        ]
      },
      'warranty': {
        name: 'Warranty Clause',
        keywords: ['warranty', 'warrants', 'guarantee', 'represents'],
        startPatterns: [
          /(?:WARRANTY|WARRANTIES|Warranty|WARRANTIES AND REPRESENTATIONS)/i,
          /(?:\w+ warrants? that)/i
        ],
        endPatterns: [
          /(?:^\d+\.\d+|\n\n)/
        ],
        extractors: [
          { field: 'duration', pattern: /(?:for|period of)\s+(\d+)\s*(?:days?|months?|years?)/i },
          { field: 'warrantor', pattern: /^(\w+(?: \w+){0,3})\s+warrants/i }
        ]
      },
      'exclusivity': {
        name: 'Exclusivity Clause',
        keywords: ['exclusive', 'exclusively', 'sole', 'non-compete'],
        startPatterns: [
          /(?:EXCLUSIVITY|Exclusivity|EXCLUSIVE RIGHTS)/i,
          /(?:exclusive|solely)/i
        ],
        endPatterns: [
          /(?:^\d+\.\d+|\n\n)/
        ],
        extractors: [
          { field: 'scope', pattern: /exclusive.*?(?:to|for)\s+(.+?)(?:\.|;|\n)/i },
          { field: 'territory', pattern: /(?:in|within|throughout)\s+(.+?)(?:\.|;|\n)/i }
        ]
      }
    }
  },
  'purchase_order': {
    name: 'Purchase Order',
    clauses: {
      'delivery_terms': {
        name: 'Delivery Terms',
        keywords: ['delivery', 'ship', 'shipment', 'delivery date'],
        startPatterns: [
          /(?:DELIVERY|Delivery|SHIPMENT)/i,
          /(?:Deliver(?:y|ies) (?:to|by|on))/i
        ],
        endPatterns: [
          /(?:^\d+\.|\n\n)/
        ],
        extractors: [
          { field: 'delivery_date', pattern: /(?:by|on|before)\s+(\d{1,2}[-\/]\d{1,2}[-\/]\d{2,4})/i },
          { field: 'ship_to', pattern: /(?:ship to|deliver to):?\s*(.+?)(?:\n|$)/i }
        ]
      }
    }
  }
};

/**
 * Extract clause from contract text using template matching
 */
export function extractClauseWithTemplate(
  contractText: string,
  clauseType: string,
  contractType: string = 'supply_agreement'
): {
  clauseText: string | null;
  extractedFields: Record<string, string>;
  confidence: number;
} {
  const template = CONTRACT_TEMPLATES[contractType];
  if (!template) {
    return { clauseText: null, extractedFields: {}, confidence: 0 };
  }

  const clausePattern = template.clauses[clauseType];
  if (!clausePattern) {
    return { clauseText: null, extractedFields: {}, confidence: 0 };
  }

  // Step 1: Find clause boundaries
  let clauseStart = -1;
  let clauseEnd = -1;
  let confidence = 0;

  // Try start patterns
  for (const startPattern of clausePattern.startPatterns) {
    const match = contractText.match(startPattern);
    if (match) {
      clauseStart = match.index!;
      confidence += 0.3;
      break;
    }
  }

  if (clauseStart === -1) {
    // Fallback: keyword search
    for (const keyword of clausePattern.keywords) {
      const index = contractText.toLowerCase().indexOf(keyword.toLowerCase());
      if (index !== -1) {
        clauseStart = index;
        confidence += 0.1;
        break;
      }
    }
  }

  if (clauseStart === -1) {
    return { clauseText: null, extractedFields: {}, confidence: 0 };
  }

  // Find clause end
  const textAfterStart = contractText.substring(clauseStart);
  for (const endPattern of clausePattern.endPatterns) {
    const match = textAfterStart.substring(10).match(endPattern);  // Skip first 10 chars to avoid matching start
    if (match) {
      clauseEnd = clauseStart + 10 + match.index!;
      confidence += 0.2;
      break;
    }
  }

  if (clauseEnd === -1) {
    // Fallback: extract next 500 characters
    clauseEnd = Math.min(clauseStart + 500, contractText.length);
    confidence += 0.1;
  }

  const clauseText = contractText.substring(clauseStart, clauseEnd).trim();

  // Step 2: Extract structured fields
  const extractedFields: Record<string, string> = {};
  for (const extractor of clausePattern.extractors) {
    const match = clauseText.match(extractor.pattern);
    if (match && match[1]) {
      extractedFields[extractor.field] = match[1].trim();
      confidence += 0.1;
    }
  }

  return {
    clauseText,
    extractedFields,
    confidence: Math.min(confidence, 1.0)
  };
}

/**
 * Enhance slave response with template-based clause extraction
 */
export async function enhanceSlaveWithTemplates(
  query: string,
  slaveResponse: string,
  chunks: SearchResult[]
): Promise<string> {
  // Detect if query is asking for a specific clause
  const clausePatterns: Record<string, string> = {
    'termination': /terminat(?:ion|e)|cancel(?:lation)?|end.*agreement/i,
    'payment_terms': /payment.*term|invoice|due.*date|net.*days/i,
    'indemnification': /indemni(?:ty|fication)|hold.*harmless/i,
    'warranty': /warrant(?:y|ies)|guarantee/i,
    'exclusivity': /exclusiv(?:e|ity)|non.*compete|sole.*right/i
  };

  let clauseType: string | null = null;
  for (const [type, pattern] of Object.entries(clausePatterns)) {
    if (pattern.test(query)) {
      clauseType = type;
      break;
    }
  }

  if (!clauseType) {
    return slaveResponse;  // Not a clause query, return as-is
  }

  // Try template extraction on each chunk
  const enhancements: string[] = [];
  for (const chunk of chunks) {
    const result = extractClauseWithTemplate(chunk.text, clauseType);
    if (result.clauseText && result.confidence > 0.5) {
      enhancements.push(`
[TEMPLATE-EXTRACTED ${clauseType.toUpperCase()}]
Document: ${chunk.original_file_name || chunk.doc_id}
Confidence: ${(result.confidence * 100).toFixed(0)}%

Clause Text:
${result.clauseText}

Extracted Fields:
${Object.entries(result.extractedFields)
  .map(([k, v]) => `- ${k}: ${v}`)
  .join('\n')}
`);
    }
  }

  if (enhancements.length > 0) {
    return slaveResponse + '\n\n--- ENHANCED WITH TEMPLATE MATCHING ---\n' + enhancements.join('\n---\n');
  }

  return slaveResponse;
}
```

**Integration with Slave Processing:**

```typescript
// masterSlaveRagService.ts - processSlaveAgent()
const response = await aiService.chat([...]);

// Enhance with template matching if it's a contract query
if (/clause|contract|agreement|term/i.test(userQuery)) {
  response.text = await enhanceSlaveWithTemplates(
    userQuery,
    response.text,
    slaveContext.originalChunks
  );
}
```

**Expected Improvement:** 85% → 92% (+7 points)

---

### **Enhancement 4: Procedural Posture Parser** 🔧
**Target:** Category 9 (Procedural Posture) - 80% → 90%  
**Effort:** 3 days  
**Impact:** Moderate

#### Implementation

```typescript
// src/utils/proceduralParser.ts

export interface CourtRuling {
  motion_type: string;
  movant: string;
  ruling: 'granted' | 'denied' | 'granted_in_part' | 'continued' | 'pending' | 'unknown';
  date: string;
  reasoning_summary?: string;
  document_source: string;
}

export interface ProceduralTimeline {
  filing_date?: string;
  complaint_date?: string;
  answer_date?: string;
  discovery_cutoff?: string;
  expert_deadline?: string;
  dispositive_motions_deadline?: string;
  trial_date?: string;
  rulings: CourtRuling[];
}

/**
 * Extract court ruling from order text
 */
export function parseCourtRuling(orderText: string, documentName: string): CourtRuling | null {
  // Motion type patterns
  const motionPatterns: Record<string, RegExp> = {
    'Motion to Dismiss': /motion to dismiss/i,
    'Motion for Summary Judgment': /motion for summary judgment/i,
    'Motion to Compel': /motion to compel/i,
    'Motion for Sanctions': /motion for sanctions/i,
    'Motion in Limine': /motion in limine/i,
    'Motion for Protective Order': /motion for protective order/i
  };

  let motionType: string | null = null;
  for (const [type, pattern] of Object.entries(motionPatterns)) {
    if (pattern.test(orderText)) {
      motionType = type;
      break;
    }
  }

  if (!motionType) {
    return null;  // Not a motion order
  }

  // Extract movant (who filed the motion)
  const movantMatch = orderText.match(/(?:filed by|brought by|(?:Plaintiff|Defendant)'?s? motion)/i);
  const movant = movantMatch ? movantMatch[0] : 'unknown';

  // Extract ruling
  let ruling: CourtRuling['ruling'] = 'unknown';
  if (/(?:motion is|hereby)\s+GRANTED/i.test(orderText)) {
    ruling = 'granted';
  } else if (/(?:motion is|hereby)\s+DENIED/i.test(orderText)) {
    ruling = 'denied';
  } else if (/GRANTED IN PART|DENIED IN PART/i.test(orderText)) {
    ruling = 'granted_in_part';
  } else if (/CONTINUED|DEFERRED/i.test(orderText)) {
    ruling = 'continued';
  } else if (/PENDING|UNDER SUBMISSION/i.test(orderText)) {
    ruling = 'pending';
  }

  // Extract date
  const dateMatch = orderText.match(/(?:dated?|entered|filed).*?(\d{1,2}[-\/]\d{1,2}[-\/]\d{2,4})/i);
  const date = dateMatch ? dateMatch[1] : 'unknown';

  // Extract brief reasoning
  const reasoningMatch = orderText.match(/(?:THEREFORE|ORDERED|FINDS?|CONCLUDES?).*?\.([^\.]{50,300}\.)/is);
  const reasoning_summary = reasoningMatch ? reasoningMatch[0].substring(0, 200) + '...' : undefined;

  return {
    motion_type: motionType,
    movant,
    ruling,
    date,
    reasoning_summary,
    document_source: documentName
  };
}

/**
 * Extract procedural timeline from case documents
 */
export function extractProceduralTimeline(chunks: SearchResult[]): ProceduralTimeline {
  const timeline: ProceduralTimeline = {
    rulings: []
  };

  for (const chunk of chunks) {
    const text = chunk.text;

    // Extract filing dates
    if (/complaint.*filed/i.test(text)) {
      const match = text.match(/(?:complaint.*filed|filed.*complaint).*?(\d{1,2}[-\/]\d{1,2}[-\/]\d{2,4})/i);
      if (match) timeline.complaint_date = match[1];
    }

    // Extract deadlines from scheduling orders
    if (/scheduling order|case management/i.test(text)) {
      const discoveryMatch = text.match(/discovery.*(?:close|complete|cutoff).*?(\d{1,2}[-\/]\d{1,2}[-\/]\d{2,4})/i);
      if (discoveryMatch) timeline.discovery_cutoff = discoveryMatch[1];

      const expertMatch = text.match(/expert.*(?:report|disclosure|deadline).*?(\d{1,2}[-\/]\d{1,2}[-\/]\d{2,4})/i);
      if (expertMatch) timeline.expert_deadline = expertMatch[1];

      const dispositivMatch = text.match(/(?:dispositive|summary judgment).*motion.*(?:due|deadline).*?(\d{1,2}[-\/]\d{1,2}[-\/]\d{2,4})/i);
      if (dispositivMatch) timeline.dispositive_motions_deadline = dispositivMatch[1];

      const trialMatch = text.match(/trial.*(?:date|set for).*?(\d{1,2}[-\/]\d{1,2}[-\/]\d{2,4})/i);
      if (trialMatch) timeline.trial_date = trialMatch[1];
    }

    // Extract court rulings
    if (/order|ruling|granted|denied/i.test(text)) {
      const ruling = parseCourtRuling(text, chunk.original_file_name || chunk.doc_id);
      if (ruling) {
        timeline.rulings.push(ruling);
      }
    }
  }

  return timeline;
}
```

**Integration with Slave Processing:**

```typescript
// masterSlaveRagService.ts - buildSlavePrompt()
if (/motion|ruling|procedural|deadline|scheduling/i.test(query)) {
  additionalInstructions.push(`
⚖️ PROCEDURAL POSTURE MODE:
- Extract MOTION TYPE (to dismiss, summary judgment, etc.)
- Extract RULING (granted, denied, granted in part)
- Extract KEY DATES (filing, hearing, ruling dates)
- Extract DEADLINES (discovery cutoff, expert reports, trial date)
- For each motion, provide:
  → Type of motion
  → Who filed it (Plaintiff/Defendant)
  → Court's ruling
  → Date of ruling
  → Brief reasoning if mentioned
- Use format: "MOTION: [type] | FILED BY: [party] | RULING: [granted/denied] | DATE: [date] | SOURCE: [doc]"`);
}
```

**Expected Improvement:** 80% → 90% (+10 points)

---

## **Tier 1 Summary**

**Total Effort:** 2 weeks (10 working days)  
**Total Impact:** +37 percentage points across 4 categories  
**New Average:** 85% → 89% (+4 points overall)

| Enhancement | Category | Before | After | Gain | Effort |
|-------------|----------|--------|-------|------|--------|
| Legal Synthesis Prompts | 1 | 80% | 90% | +10% | 3 days |
| Legal Argument Prompts | 8 | 80% | 90% | +10% | 3 days |
| Contract Templates | 5 | 85% | 92% | +7% | 4 days |
| Procedural Parser | 9 | 80% | 90% | +10% | 3 days |

---

## 🔧 TIER 2: Moderate Effort (Weeks 3-6)

### **Phase 2A: Temporal Reasoning Module** ⏰
**Target:** Category 3 (Timeline) - 80% → 90%  
**Effort:** 2 weeks  
**Impact:** High for timeline queries

#### Implementation

```typescript
// src/services/temporalReasoningService.ts

export interface TemporalEvent {
  event_id: string;
  date: Date;
  date_precision: 'exact' | 'approximate' | 'range';
  actor: string;
  action: string;
  object?: string;
  source_document: string;
  source_text: string;
  confidence: number;
}

export interface TemporalSequence {
  before: TemporalEvent;
  after: TemporalEvent;
  relationship: 'causal' | 'sequential' | 'concurrent' | 'unrelated';
  confidence: number;
  reasoning: string;
}

export interface Timeline {
  events: TemporalEvent[];
  sequences: TemporalSequence[];
  date_range: { min: Date; max: Date };
}

/**
 * Extract temporal events from documents
 */
export async function extractTemporalEvents(
  chunks: SearchResult[],
  query: string,
  querySpec?: QuerySpec
): Promise<TemporalEvent[]> {
  const events: TemporalEvent[] = [];

  // Use LLM to extract events with dates
  const systemPrompt = `You are an expert at extracting temporal events from legal documents.

For each event mentioned in the text:
1. Extract the DATE (exact or approximate)
2. Extract the ACTOR (who did it)
3. Extract the ACTION (what they did)
4. Extract the OBJECT (what it affected, if applicable)

Return JSON array format:
[
  {
    "date": "2020-01-15",
    "date_precision": "exact",
    "actor": "Airtech",
    "action": "sent termination letter",
    "object": "Air Rover relationship",
    "source_text": "On January 15, 2020, Airtech sent a termination letter..."
  }
]`;

  const userPrompt = `Extract all temporal events from these document excerpts:

${chunks.map((c, i) => `
[Document ${i + 1}: ${c.original_file_name || c.doc_id}]
${c.text.substring(0, 1000)}
`).join('\n---\n')}

Return ONLY valid JSON array of events.`;

  const aiSvc = await import('./aiService');
  const response = await aiSvc.default.chat([
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt }
  ], {
    model: 'gpt-4o-mini',
    temperature: 0.1,
    operation: 'temporal-extraction'
  });

  // Parse JSON response
  try {
    const jsonMatch = response.text.match(/\[[\s\S]*\]/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      for (let i = 0; i < parsed.length; i++) {
        const event = parsed[i];
        events.push({
          event_id: `event_${Date.now()}_${i}`,
          date: new Date(event.date),
          date_precision: event.date_precision || 'exact',
          actor: event.actor,
          action: event.action,
          object: event.object,
          source_document: chunks[0].original_file_name || chunks[0].doc_id,
          source_text: event.source_text,
          confidence: 0.85
        });
      }
    }
  } catch (error) {
    console.error('Failed to parse temporal events:', error);
  }

  return events;
}

/**
 * Detect temporal sequences and causal relationships
 */
export function detectSequences(
  events: TemporalEvent[],
  query: string
): TemporalSequence[] {
  const sequences: TemporalSequence[] = [];

  // Sort events by date
  const sortedEvents = [...events].sort((a, b) => a.date.getTime() - b.date.getTime());

  // Look for sequential patterns
  for (let i = 0; i < sortedEvents.length - 1; i++) {
    const current = sortedEvents[i];
    const next = sortedEvents[i + 1];

    // Check if events are within reasonable time window (e.g., 90 days)
    const daysDiff = (next.date.getTime() - current.date.getTime()) / (1000 * 60 * 60 * 24);
    if (daysDiff > 90) continue;

    // Detect causal patterns
    let relationship: TemporalSequence['relationship'] = 'sequential';
    let confidence = 0.6;
    let reasoning = 'Events occurred in sequence';

    // Causal indicators
    const causalKeywords = ['after', 'because', 'due to', 'resulted in', 'led to', 'caused'];
    const nextText = next.source_text.toLowerCase();
    for (const keyword of causalKeywords) {
      if (nextText.includes(keyword)) {
        relationship = 'causal';
        confidence = 0.8;
        reasoning = `Causal relationship detected (keyword: "${keyword}")`;
        break;
      }
    }

    // Check for same actor (increases likelihood of causal relationship)
    if (current.actor === next.actor) {
      confidence += 0.1;
      reasoning += '; Same actor in both events';
    }

    sequences.push({
      before: current,
      after: next,
      relationship,
      confidence: Math.min(confidence, 1.0),
      reasoning
    });
  }

  return sequences;
}

/**
 * Build comprehensive timeline
 */
export async function buildTimeline(
  query: string,
  chunks: SearchResult[],
  querySpec?: QuerySpec
): Promise<Timeline> {
  // Extract events
  const events = await extractTemporalEvents(chunks, query, querySpec);

  // Detect sequences
  const sequences = detectSequences(events, query);

  // Determine date range
  const dates = events.map(e => e.date.getTime());
  const dateRange = {
    min: new Date(Math.min(...dates)),
    max: new Date(Math.max(...dates))
  };

  return {
    events: events.sort((a, b) => a.date.getTime() - b.date.getTime()),
    sequences,
    date_range: dateRange
  };
}

/**
 * Synthesize timeline answer for user query
 */
export function synthesizeTimelineAnswer(
  timeline: Timeline,
  query: string
): string {
  let answer = `# Timeline of Events\n\n`;
  answer += `**Date Range:** ${timeline.date_range.min.toISOString().split('T')[0]} to ${timeline.date_range.max.toISOString().split('T')[0]}\n\n`;
  answer += `**Total Events:** ${timeline.events.length}\n\n`;

  answer += `## Chronological Event List\n\n`;
  for (const event of timeline.events) {
    answer += `**${event.date.toISOString().split('T')[0]}** - ${event.actor} ${event.action}`;
    if (event.object) answer += ` (${event.object})`;
    answer += `\n  *Source: ${event.source_document}*\n\n`;
  }

  // Add causal sequences if detected
  const causalSeqs = timeline.sequences.filter(s => s.relationship === 'causal');
  if (causalSeqs.length > 0) {
    answer += `\n## Causal Relationships Detected\n\n`;
    for (const seq of causalSeqs) {
      answer += `- **${seq.before.date.toISOString().split('T')[0]}:** ${seq.before.actor} ${seq.before.action}\n`;
      answer += `  → Led to (${Math.round(seq.confidence * 100)}% confidence) →\n`;
      answer += `  **${seq.after.date.toISOString().split('T')[0]}:** ${seq.after.actor} ${seq.after.action}\n`;
      answer += `  *Reasoning: ${seq.reasoning}*\n\n`;
    }
  }

  return answer;
}
```

**Integration with Master-Slave:**

```typescript
// masterSlaveRagService.ts - Master decides to use timeline builder
if (queryType === 'TEMPORAL_SEQUENCE' || /timeline|chronolog|sequence|when.*after/i.test(query)) {
  const timeline = await buildTimeline(query, allChunks, querySpec);
  const timelineAnswer = synthesizeTimelineAnswer(timeline, query);
  
  // Use timeline answer as primary response
  finalResponse = timelineAnswer;
}
```

**Expected Improvement:** 80% → 90% (+10 points)

---

### **Phase 2B: Relationship Graph Module** 🕸️
**Target:** Category 4 (Witness/Person) - 84% → 92%  
**Effort:** 2 weeks  
**Impact:** High for person-centric queries

#### Implementation

```typescript
// src/services/relationshipGraphService.ts

export interface EntityNode {
  entity_id: string;
  name: string;
  type: 'person' | 'organization' | 'location' | 'product';
  aliases: string[];
  metadata: {
    titles?: string[];
    roles?: string[];
    dates_active?: { start?: string; end?: string };
  };
}

export interface EntityRelationship {
  relationship_id: string;
  source: string;  // entity_id
  target: string;  // entity_id
  type: string;    // 'employed_by', 'sold_to', 'communicated_with', etc.
  evidence: Array<{
    document: string;
    quote: string;
    date?: string;
    confidence: number;
  }>;
  strength: number;  // 0-1
}

export interface RelationshipGraph {
  nodes: EntityNode[];
  relationships: EntityRelationship[];
}

/**
 * Extract entity relationships from documents
 */
export async function buildRelationshipGraph(
  focusEntity: string,
  chunks: SearchResult[]
): Promise<RelationshipGraph> {
  const graph: RelationshipGraph = {
    nodes: [],
    relationships: []
  };

  // Extract relationships using LLM
  const systemPrompt = `You are an expert at extracting entity relationships from legal documents.

For the focus entity "${focusEntity}", extract:
1. All other entities mentioned in connection with this entity
2. The type of relationship (employed_by, sold_to, communicated_with, supervised, etc.)
3. Evidence for the relationship (direct quote from document)
4. Date of relationship (if mentioned)

Return JSON format:
{
  "nodes": [
    {
      "name": "Entity Name",
      "type": "person",
      "metadata": {
        "titles": ["General Manager", "CEO"],
        "roles": ["decision maker"]
      }
    }
  ],
  "relationships": [
    {
      "source": "EntityA",
      "target": "EntityB",
      "type": "employed_by",
      "evidence": [{
        "quote": "...",
        "date": "2020-01-15",
        "confidence": 0.9
      }]
    }
  ]
}`;

  const userPrompt = `Extract all relationships for "${focusEntity}" from these documents:

${chunks.map((c, i) => `
[Document ${i + 1}: ${c.original_file_name || c.doc_id}]
${c.text.substring(0, 800)}
`).join('\n---\n')}

Return ONLY valid JSON.`;

  const aiSvc = await import('./aiService');
  const response = await aiSvc.default.chat([
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt }
  ], {
    model: 'gpt-4o',  // Use stronger model for relationship extraction
    temperature: 0.1,
    operation: 'relationship-extraction'
  });

  // Parse JSON response
  try {
    const jsonMatch = response.text.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      
      // Add nodes
      for (const node of parsed.nodes || []) {
        graph.nodes.push({
          entity_id: `entity_${Date.now()}_${Math.random()}`,
          name: node.name,
          type: node.type || 'person',
          aliases: node.aliases || [],
          metadata: node.metadata || {}
        });
      }

      // Add relationships
      for (const rel of parsed.relationships || []) {
        const sourceNode = graph.nodes.find(n => n.name === rel.source);
        const targetNode = graph.nodes.find(n => n.name === rel.target);
        
        if (sourceNode && targetNode) {
          graph.relationships.push({
            relationship_id: `rel_${Date.now()}_${Math.random()}`,
            source: sourceNode.entity_id,
            target: targetNode.entity_id,
            type: rel.type,
            evidence: rel.evidence || [],
            strength: calculateRelationshipStrength(rel.evidence || [])
          });
        }
      }
    }
  } catch (error) {
    console.error('Failed to parse relationship graph:', error);
  }

  return graph;
}

/**
 * Calculate relationship strength based on evidence
 */
function calculateRelationshipStrength(evidence: any[]): number {
  if (evidence.length === 0) return 0.3;
  if (evidence.length === 1) return 0.6;
  if (evidence.length >= 3) return 0.9;
  return 0.7;
}

/**
 * Synthesize relationship answer
 */
export function synthesizeRelationshipAnswer(
  graph: RelationshipGraph,
  focusEntity: string,
  query: string
): string {
  let answer = `# Relationships for ${focusEntity}\n\n`;

  // Find focus entity node
  const focusNode = graph.nodes.find(n => 
    n.name.toLowerCase().includes(focusEntity.toLowerCase())
  );

  if (focusNode) {
    answer += `## Entity Profile\n`;
    answer += `**Name:** ${focusNode.name}\n`;
    if (focusNode.metadata.titles && focusNode.metadata.titles.length > 0) {
      answer += `**Titles:** ${focusNode.metadata.titles.join(', ')}\n`;
    }
    if (focusNode.metadata.roles && focusNode.metadata.roles.length > 0) {
      answer += `**Roles:** ${focusNode.metadata.roles.join(', ')}\n`;
    }
    answer += `\n`;

    // Find all relationships involving this entity
    const relatedRels = graph.relationships.filter(r => 
      r.source === focusNode.entity_id || r.target === focusNode.entity_id
    );

    if (relatedRels.length > 0) {
      answer += `## Relationships (${relatedRels.length} found)\n\n`;
      for (const rel of relatedRels) {
        const sourceNode = graph.nodes.find(n => n.entity_id === rel.source);
        const targetNode = graph.nodes.find(n => n.entity_id === rel.target);
        
        if (sourceNode && targetNode) {
          answer += `### ${sourceNode.name} → ${rel.type} → ${targetNode.name}\n`;
          answer += `**Strength:** ${Math.round(rel.strength * 100)}%\n`;
          answer += `**Evidence:**\n`;
          for (const ev of rel.evidence) {
            answer += `- "${ev.quote.substring(0, 150)}..." `;
            answer += `(${ev.document}`;
            if (ev.date) answer += `, ${ev.date}`;
            answer += `)\n`;
          }
          answer += `\n`;
        }
      }
    }
  } else {
    answer += `*Note: Could not find detailed profile for ${focusEntity} in the provided documents.*\n`;
  }

  return answer;
}
```

**Expected Improvement:** 84% → 92% (+8 points)

---

## **Tier 2 Summary**

**Total Effort:** 4 weeks  
**Total Impact:** +18 percentage points across 2 categories  
**New Average:** 89% → 91% (+2 points overall)

---

## 🏗️ TIER 3: Heavy Lift (Weeks 7-8)

### **Custom Module: Discovery Compliance Tracker** 📋
**Target:** Category 6 (Discovery) - 75% → 90%  
**Effort:** 2 weeks  
**Impact:** High for discovery queries

Due to space constraints, I'll provide a high-level outline:

**Key Components:**
1. **Discovery Request Parser** - Extract requests from discovery documents
2. **Production Log Tracker** - Track what was produced and when
3. **State Manager** - Track "outstanding" vs "completed" requests
4. **Cross-Reference Engine** - Link requests to productions

**Expected Improvement:** 75% → 90% (+15 points)

---

## 📊 Final State After All Enhancements

| Category | Before | After | Gain | Tier |
|----------|--------|-------|------|------|
| 2. Document Retrieval | 97% | 98% | +1% | Tier 1 |
| 7. Damages / Numbers | 93% | 95% | +2% | Tier 1 |
| 10. QA / Sanity Checks | 93% | 95% | +2% | Tier 1 |
| 5. Contract / Clauses | 85% | 92% | +7% | Tier 1 |
| 1. Case Overview | 80% | 90% | +10% | Tier 1 |
| 8. Legal Arguments | 80% | 90% | +10% | Tier 1 |
| 9. Procedural Posture | 80% | 90% | +10% | Tier 1 |
| 3. Timeline / Chronology | 80% | 90% | +10% | Tier 2 |
| 4. Witness / Person | 84% | 92% | +8% | Tier 2 |
| 6. Discovery Tracking | 75% | 90% | +15% | Tier 3 |

**Overall Average: 85% → 93% (+8 points)** 🎯

**All categories now at 90%+ accuracy!** ✅

---

## 🎯 Implementation Priority

### **Week 1-2 (Do NOW):**
1. Legal Synthesis Prompts (3 days)
2. Legal Argument Prompts (3 days)
3. Contract Templates (4 days)
4. Procedural Parser (3 days)

**Result:** 85% → 89% average

### **Week 3-6 (Do Next):**
1. Temporal Reasoning Module (2 weeks)
2. Relationship Graph Module (2 weeks)

**Result:** 89% → 91% average

### **Week 7-8 (Optional):**
1. Discovery Compliance Tracker (2 weeks)

**Result:** 91% → 93% average

---

## 💡 Quick Start Guide

**Start with Tier 1 (highest ROI):**

1. **Copy prompt files** from this document
2. **Integrate into existing code** (examples provided)
3. **Test on real queries** from each category
4. **Iterate prompts** based on results

**Then move to Tier 2** once Tier 1 is solid.

**Tier 3 is optional** - only needed if discovery tracking is critical.

---

## 🎉 Bottom Line

**You CAN excel in ALL 10 categories!**

- ✅ **Tier 1 alone gets you to 89%** (4 points gain in 2 weeks)
- ✅ **Tier 1 + Tier 2 gets you to 91%** (6 points gain in 6 weeks)
- ✅ **All tiers get you to 93%** (8 points gain in 8 weeks)

**Start with Tier 1 - it's mostly prompt engineering and high-impact!**

---

**Ready to implement? Start with Legal Synthesis Prompts - copy the code from this doc and integrate it! 🚀**

