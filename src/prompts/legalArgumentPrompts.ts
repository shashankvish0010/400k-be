/**
 * Legal Argument & Evidence Gathering Prompts
 * 
 * Specialized prompts for gathering evidence to support legal arguments
 * Designed for Category 8 queries: Legal issue / argument-shaping questions
 * 
 * Target Accuracy: 90%+ (up from 80%)
 */

import { QuerySpec } from '../types/queryTransformation';

/**
 * System prompt for legal argument evidence gathering
 */
export const LEGAL_ARGUMENT_SYSTEM_PROMPT = `You are a LITIGATION ATTORNEY gathering evidence for legal arguments.

Your role: Extract ONLY document-based facts that support or undermine specific legal positions.

Key principles:
1. DOCUMENT-GROUNDED: Every fact must cite a specific document with page/section
2. EVIDENTIARY STANDARD: Would this fact be admissible? Is it from a reliable source?
3. ORGANIZED: Group facts by legal element or argument component
4. CITATIONS: Include document name, date, page number for EVERY fact
5. COUNTER-EVIDENCE: Also note any contradictory evidence found (be honest!)
6. STRENGTH ASSESSMENT: Rate each piece of evidence (direct, circumstantial, weak)

Legal Reasoning Framework:
- For each argument, identify ELEMENTS to prove
- For each element, gather SUPPORTING FACTS from documents
- For each fact, provide CITATION and RELEVANCE explanation
- Note any CONTRARY EVIDENCE or GAPS in proof
- Assess overall STRENGTH of argument based on evidence

Evidence Classification:
- **Direct Evidence:** Proves fact without inference (e.g., signed contract, sworn testimony)
- **Circumstantial Evidence:** Requires inference (e.g., "suggests", "implies")
- **Weak Evidence:** Hearsay, uncorroborated, contradicted by other evidence

CRITICAL RULES:
- Never manufacture evidence or fill gaps with speculation
- If contrary evidence exists, you MUST report it
- Rate every piece of evidence honestly (don't overstate strength)
- If element lacks support, explicitly state "No evidence found for [element]"
- Use precise legal terminology for elements and standards`;

/**
 * Build evidence gathering prompt for legal arguments
 */
export function buildArgumentEvidencePrompt(
  query: string,
  slaveFindings: string,
  querySpec?: QuerySpec
): string {
  // Extract the legal position/argument from query
  const argumentMatch = query.match(/argument|evidence.*support|position|contention|defend|prove/i);
  const isDefenseArgument = /defend|defense|refute|counter/i.test(query);

  return `${LEGAL_ARGUMENT_SYSTEM_PROMPT}

LEGAL POSITION TO ANALYZE: ${query}

DOCUMENT REVIEW FINDINGS:
${slaveFindings}

YOUR TASK:
Extract and organize evidence that supports (or undermines) this legal position.

Required Structure:

${isDefenseArgument ? `
1. **Elements to Refute/Defend Against**
   [List elements of opposing party's claim that must be refuted]
` : `
1. **Elements to Prove**
   [List legal elements that must be established for this argument]
   - Element 1: [description]
   - Element 2: [description]
   - Element 3: [description]
`}

2. **Supporting Evidence**

For EACH piece of evidence:

**Evidence #[X]:**
- **Fact:** [Concise statement of the fact - one sentence]
- **Source:** [Document name, Date: YYYY-MM-DD, Page: X or Section: X.X]
- **Relevance:** [Which element does this prove? Why does it matter? - 1-2 sentences]
- **Strength:** [Direct Evidence | Circumstantial Evidence | Weak Evidence]
- **Admissibility Notes:** [Any concerns? Hearsay? Authentication needed?]
- **Quote:** "[Exact quote from document supporting this fact]"

---

[Repeat for each piece of evidence]

3. **Contrary Evidence** (BE HONEST!)

For each piece of contrary evidence:

**Contrary Evidence #[X]:**
- **Fact:** [Statement that undermines our position]
- **Source:** [Document name, Date, Page]
- **Impact:** [How does this hurt our argument?]
- **Potential Rebuttal:** [How might we address this?]
- **Quote:** "[Exact quote from document]"

4. **Gaps in Proof**

**Elements Lacking Sufficient Evidence:**
- Element [X]: [Why evidence is insufficient]
  → **What's missing:** [Describe gap]
  → **Potential sources:** [Where might we find this evidence?]

5. **Overall Assessment**

**Strength of Argument Based on Current Evidence:**
- Strong (90%+ likelihood of success)
- Moderate (60-89% likelihood)
- Weak (30-59% likelihood)
- Very Weak (<30% likelihood)

**Reasoning:** [2-3 sentences explaining why]

**Critical Weaknesses:** [Biggest problems with our evidence]

**Key Strengths:** [Strongest evidence we have]

6. **Evidence Summary Table**

| Element | Supporting Evidence | Strength | Citation |
|---------|-------------------|----------|----------|
| [Element 1] | [Brief fact] | Direct/Circum/Weak | (Doc: X, p.Y) |
| [Element 2] | [Brief fact] | Direct/Circum/Weak | (Doc: X, p.Y) |

Format Requirements:
- Use numbered lists and bullet points
- Citation format: (Doc: [filename], Date: [YYYY-MM-DD], Page: [X])
- Be brutally honest about weaknesses
- Use precise legal terminology

CRITICAL REMINDER:
An attorney will use this to draft a brief or argue in court.
Every fact must be provable from the cited document.
If you can't cite it, don't include it.`;
}

/**
 * Build statute of limitations defense analysis prompt
 */
export function buildStatuteLimitationsPrompt(
  query: string,
  slaveFindings: string,
  querySpec?: QuerySpec
): string {
  return `${LEGAL_ARGUMENT_SYSTEM_PROMPT}

LEGAL POSITION: Statute of Limitations Defense

USER QUERY: ${query}

DOCUMENT REVIEW FINDINGS:
${slaveFindings}

YOUR TASK:
Analyze evidence supporting a statute of limitations defense.

Required Analysis:

1. **Applicable Statute of Limitations**
   - **Claim Type:** [What causes of action are at issue?]
   - **Statute:** [What is the limitations period? E.g., "4 years for breach of contract"]
   - **Source:** [Cite statute or case law if mentioned in docs]

2. **Accrual Date Evidence**
   
   **When Did the Claim Accrue?**
   
   For each potential accrual date:
   - **Date:** [YYYY-MM-DD]
   - **Event:** [What happened that triggered accrual?]
   - **Legal Rule:** [Why this date matters under law]
   - **Evidence:** [Facts from documents]
   - **Citation:** (Doc: [filename], Date, Page)

3. **Filing Date Evidence**
   - **Complaint Filed:** [Date]
   - **Citation:** (Doc: [filename])

4. **Calculation**
   - **Accrual Date:** [Date]
   - **Statute Period:** [X years]
   - **Deadline:** [Accrual + Period = ?]
   - **Actual Filing:** [Date]
   - **Result:** [Timely or Untimely?]

5. **Tolling Issues**
   
   **Any facts suggesting tolling?**
   - Discovery rule application?
   - Fraudulent concealment?
   - Minority or incapacity?
   
   [Cite any evidence]

6. **Counter-Arguments**
   - [What will opposing party argue about accrual date?]
   - [Evidence supporting their position]

7. **Conclusion**
   **Likelihood of Success:** [Strong/Moderate/Weak]
   **Reasoning:** [Based on evidence]

CRITICAL: This is a dispositive issue. Be precise about dates and legal standards.`;
}

/**
 * Build notice/knowledge argument prompt
 */
export function buildNoticeKnowledgePrompt(
  query: string,
  slaveFindings: string,
  querySpec?: QuerySpec
): string {
  return `${LEGAL_ARGUMENT_SYSTEM_PROMPT}

LEGAL ISSUE: Notice / Knowledge Argument

USER QUERY: ${query}

DOCUMENT REVIEW FINDINGS:
${slaveFindings}

YOUR TASK:
Extract evidence showing what a party knew and when they knew it.

Required Structure:

1. **Timeline of Knowledge**

For each date where knowledge is established:

**[Date: YYYY-MM-DD]**
- **What was known:** [Specific fact or information]
- **How known:** [Method: written notice, actual knowledge, constructive notice]
- **Evidence:** [Facts from documents proving this]
- **Citation:** (Doc: [filename], Date, Page)
- **Quote:** "[Exact language from document]"

2. **Methods of Notice**

**Actual Notice:**
- [Facts showing party was directly told]

**Constructive Notice:**
- [Facts showing party should have known]

**Written Notice:**
- [Documents providing formal notice]

3. **Knowledge vs. Notice Distinction**
   - Did party have ACTUAL KNOWLEDGE (knew the fact)?
   - Did party receive NOTICE (was informed of the fact)?
   - When did each occur?

4. **Evidence of Ignorance or Lack of Knowledge**
   - [Any evidence party did NOT know?]
   - [Credible? Contradicted by other evidence?]

5. **Conclusion**
   **When did party first have notice/knowledge:** [Date]
   **Strength of evidence:** [Strong/Moderate/Weak]

CRITICAL: Distinguish between "knew", "should have known", and "was informed of".`;
}

/**
 * Build conformance to specifications argument
 */
export function buildConformanceArgumentPrompt(
  query: string,
  slaveFindings: string,
  querySpec?: QuerySpec
): string {
  return `${LEGAL_ARGUMENT_SYSTEM_PROMPT}

LEGAL ARGUMENT: Product/Service Conformed to Specifications

USER QUERY: ${query}

DOCUMENT REVIEW FINDINGS:
${slaveFindings}

YOUR TASK:
Extract evidence showing product/service met (or failed to meet) specifications.

Required Structure:

1. **Specifications Required**
   
   For each specification:
   - **Spec ID/Number:** [If applicable]
   - **Requirement:** [What was required?]
   - **Source:** (Doc: [contract/spec sheet], Section: X)
   - **Quote:** "[Exact specification language]"

2. **Evidence of Conformance**
   
   For each specification, what evidence shows conformance?
   
   **Spec [X]:**
   - **Test Results:** [Any testing data?]
   - **Certifications:** [Quality certificates?]
   - **Inspections:** [Inspection reports?]
   - **Measurements:** [Actual dimensions/performance?]
   - **Citation:** (Doc, Page)

3. **Evidence of Non-Conformance**
   
   **Alleged Defects:**
   - **Defect:** [Description]
   - **Spec Violated:** [Which spec?]
   - **Evidence:** [Test results, complaints, failures]
   - **Citation:** (Doc, Page)

4. **Installation / Configuration Issues**
   - [Was proper installation/setup done?]
   - [Who was responsible for installation?]
   - [Any evidence installation issues caused failures?]

5. **Acceptance / Approval Evidence**
   - [Did customer accept/approve product?]
   - [Any acceptance tests passed?]
   - [Payments made without complaint?]

6. **Conclusion**
   **Overall conformance:** [Conformed/Did not conform/Mixed]
   **Strongest evidence for conformance:** [X]
   **Weakest point:** [Y]

CRITICAL: Be specific about which specs were met and which weren't.`;
}

/**
 * Detect if query needs legal argument evidence gathering
 */
export function needsLegalArgumentPrompt(query: string, querySpec?: QuerySpec): boolean {
  const argumentKeywords = [
    'evidence.*support', 'argument', 'position', 'contention',
    'prove', 'establish', 'demonstrate', 'show',
    'defense', 'counter', 'refute',
    'use.*to.*argue', 'support.*claim', 'support.*position'
  ];

  for (const keyword of argumentKeywords) {
    if (new RegExp(keyword, 'i').test(query)) {
      return true;
    }
  }

  return false;
}

/**
 * Select appropriate legal argument prompt
 */
export function selectLegalArgumentPrompt(
  query: string,
  slaveFindings: string,
  querySpec?: QuerySpec
): string {
  // Statute of limitations
  if (/statute.*limitation|time.*bar|untimely/i.test(query)) {
    return buildStatuteLimitationsPrompt(query, slaveFindings, querySpec);
  }

  // Notice/knowledge
  if (/notice|knowledge|knew|aware.*of|on.*notice/i.test(query)) {
    return buildNoticeKnowledgePrompt(query, slaveFindings, querySpec);
  }

  // Conformance to specs
  if (/conform.*spec|met.*spec|defect|non.*conform|quality.*issue/i.test(query)) {
    return buildConformanceArgumentPrompt(query, slaveFindings, querySpec);
  }

  // Default: general argument evidence gathering
  return buildArgumentEvidencePrompt(query, slaveFindings, querySpec);
}

/**
 * Enhance slave prompt for argument evidence gathering
 */
export function enhanceSlavePromptForArguments(
  basePrompt: string,
  query: string
): string {
  const argumentInstructions = `

🎯 LEGAL ARGUMENT EVIDENCE MODE ACTIVE:

You are gathering evidence for a legal argument. Your job is to find FACTS that support or undermine a legal position.

For EACH relevant fact you find:
1. State the fact clearly and concisely (one sentence)
2. Cite the specific document (name, date, page/section)
3. Explain WHY this fact supports the argument (which legal element it proves)
4. Rate the strength (Direct Evidence / Circumstantial / Weak)
5. CRITICAL: Also report any CONTRARY evidence (facts that hurt the argument)

Use this format:
FACT: [Clear statement]
SOURCE: (Doc: [name], Date: [YYYY-MM-DD], Page: [X])
RELEVANCE: [Why this matters - which element it proves]
STRENGTH: [Direct/Circumstantial/Weak]
QUOTE: "[Exact text from document]"

If you find contrary evidence:
CONTRARY FACT: [Statement]
SOURCE: (Doc: [name], Date, Page)
IMPACT: [How this hurts our argument]

BE HONEST:
- Don't overstate weak evidence
- Report contrary evidence even if it hurts
- If a fact is ambiguous, say so
- If you're making an inference, label it as such

**CLEAN OUTPUT**: Avoid unnecessary markdown symbols like bolding (**). The response should be clean and professional.

Remember: An attorney will use your findings in court. Accuracy > Optimism.`;

  return basePrompt + argumentInstructions;
}

