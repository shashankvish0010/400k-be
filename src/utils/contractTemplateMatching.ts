/**
 * Contract Template Matching Utility
 * 
 * Provides structured extraction of contract clauses using template-based pattern matching
 * Designed for Category 5 queries: Contract / clause-level questions
 * 
 * Target Accuracy: 92%+ (up from 85%)
 */

import { SearchResult } from '../services/searchService';
import logger from './logger';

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

export interface ExtractedClause {
  clauseText: string | null;
  extractedFields: Record<string, string>;
  confidence: number;
  clauseType: string;
  documentSource: string;
}

/**
 * Comprehensive contract templates for common document types
 */
export const CONTRACT_TEMPLATES: Record<string, ContractTemplate> = {
  'supply_agreement': {
    name: 'Supply Agreement',
    clauses: {
      'termination': {
        name: 'Termination Clause',
        keywords: ['termination', 'terminate', 'cancellation', 'cancel', 'end agreement', 'cease'],
        startPatterns: [
          /(?:TERMINATION|Termination|CANCELLATION|Cancellation)/i,
          /(?:This Agreement (?:may be|shall be|can be) terminated)/i,
          /(?:Either party may terminate)/i,
          /(?:Article|Section|Clause)\s+\d+[\.:]\s*Termination/i
        ],
        endPatterns: [
          /(?:^\d+\.\d+[\.:]\s+[A-Z])/m,  // Next section number
          /\n\n(?:[A-Z\s]{5,}:)/,           // Next major header
          /(?:Article|Section|Clause)\s+\d+/i  // Next article/section
        ],
        extractors: [
          { field: 'notice_period', pattern: /(\d+)\s*(?:days?|months?|weeks?)\s*(?:advance\s+)?(?:notice|written notice)/i },
          { field: 'notice_method', pattern: /(?:notice.*by|delivered by|sent via)\s+([^.;]+)/i },
          { field: 'termination_grounds', pattern: /(?:for|upon|in the event of|if)\s+(.+?)(?:\.|;|\n)/i },
          { field: 'termination_party', pattern: /((?:Either|Any|The) party|Plaintiff|Defendant|Buyer|Seller|Client|Vendor)/i }
        ]
      },
      'payment_terms': {
        name: 'Payment Terms',
        keywords: ['payment', 'invoice', 'due', 'net', 'payable', 'billing', 'fees'],
        startPatterns: [
          /(?:PAYMENT TERMS|Payment Terms|INVOICING|BILLING)/i,
          /(?:Payment shall be|Payments? are? due)/i,
          /(?:Invoices? (?:shall be|are) due)/i,
          /(?:Article|Section|Clause)\s+\d+[\.:]\s*Payment/i
        ],
        endPatterns: [
          /(?:^\d+\.\d+[\.:]\s+[A-Z])/m,
          /\n\n(?:[A-Z\s]{5,}:)/,
          /(?:Article|Section|Clause)\s+\d+/i
        ],
        extractors: [
          { field: 'payment_due', pattern: /(?:net|within|due in)\s+(\d+)\s*days?/i },
          { field: 'late_fee', pattern: /(?:late fee|interest|penalty|charge).*?(\d+(?:\.\d+)?)\s*%/i },
          { field: 'currency', pattern: /\b(USD|EUR|GBP|JPY|KRW|CNY|CAD|AUD)\b/i },
          { field: 'payment_method', pattern: /(?:by|via|through)\s+(wire transfer|check|ACH|credit card|bank transfer)/i }
        ]
      },
      'indemnification': {
        name: 'Indemnification Clause',
        keywords: ['indemnify', 'indemnification', 'hold harmless', 'defend', 'indemnity'],
        startPatterns: [
          /(?:INDEMNIFICATION|Indemnification|HOLD HARMLESS|DEFENSE)/i,
          /(?:\w+(?: \w+){0,3})\s+shall indemnify/i,
          /(?:Article|Section|Clause)\s+\d+[\.:]\s*Indemni/i
        ],
        endPatterns: [
          /(?:^\d+\.\d+[\.:]\s+[A-Z])/m,
          /\n\n(?:[A-Z\s]{5,}:)/,
          /(?:Article|Section|Clause)\s+\d+/i
        ],
        extractors: [
          { field: 'indemnifying_party', pattern: /^(\w+(?: \w+){0,3})\s+shall indemnify/i },
          { field: 'indemnified_party', pattern: /shall indemnify\s+(\w+(?: \w+){0,3})/i },
          { field: 'scope', pattern: /against\s+(.+?)(?:\.|;|\n)/i },
          { field: 'exclusions', pattern: /(?:except|excluding|other than)\s+(.+?)(?:\.|;|\n)/i }
        ]
      },
      'warranty': {
        name: 'Warranty Clause',
        keywords: ['warranty', 'warrants', 'guarantee', 'guarantees', 'represents', 'representation'],
        startPatterns: [
          /(?:WARRANTY|WARRANTIES|Warranty|WARRANTIES AND REPRESENTATIONS)/i,
          /(?:\w+(?: \w+){0,3})\s+warrants? that/i,
          /(?:Article|Section|Clause)\s+\d+[\.:]\s*Warrant/i
        ],
        endPatterns: [
          /(?:^\d+\.\d+[\.:]\s+[A-Z])/m,
          /\n\n(?:[A-Z\s]{5,}:)/,
          /(?:Article|Section|Clause)\s+\d+/i
        ],
        extractors: [
          { field: 'duration', pattern: /(?:for|period of)\s+(\d+)\s*(?:days?|months?|years?)/i },
          { field: 'warrantor', pattern: /^(\w+(?: \w+){0,3})\s+warrants/i },
          { field: 'warranty_type', pattern: /(express|implied|limited|full|extended)/i }
        ]
      },
      'exclusivity': {
        name: 'Exclusivity Clause',
        keywords: ['exclusive', 'exclusively', 'sole', 'non-compete', 'exclusivity'],
        startPatterns: [
          /(?:EXCLUSIVITY|Exclusivity|EXCLUSIVE RIGHTS|NON-COMPETE)/i,
          /(?:exclusive|solely|only)/i,
          /(?:Article|Section|Clause)\s+\d+[\.:]\s*Exclusiv/i
        ],
        endPatterns: [
          /(?:^\d+\.\d+[\.:]\s+[A-Z])/m,
          /\n\n(?:[A-Z\s]{5,}:)/,
          /(?:Article|Section|Clause)\s+\d+/i
        ],
        extractors: [
          { field: 'scope', pattern: /exclusive.*?(?:to|for)\s+(.+?)(?:\.|;|\n)/i },
          { field: 'territory', pattern: /(?:in|within|throughout)\s+(.+?)(?:\.|;|\n)/i },
          { field: 'duration', pattern: /(?:for|period of)\s+(\d+)\s*(?:years?|months?)/i }
        ]
      },
      'limitation_liability': {
        name: 'Limitation of Liability',
        keywords: ['limitation', 'liability', 'damages', 'consequential', 'liable'],
        startPatterns: [
          /(?:LIMITATION OF LIABILITY|Limitation of Liability|DAMAGES)/i,
          /(?:shall not be liable|liability.*limited|maximum liability)/i,
          /(?:Article|Section|Clause)\s+\d+[\.:]\s*Liabilit/i
        ],
        endPatterns: [
          /(?:^\d+\.\d+[\.:]\s+[A-Z])/m,
          /\n\n(?:[A-Z\s]{5,}:)/,
          /(?:Article|Section|Clause)\s+\d+/i
        ],
        extractors: [
          { field: 'cap_amount', pattern: /(?:limited to|not exceed|maximum of)\s+\$?\s*([\d,]+)/i },
          { field: 'excluded_damages', pattern: /(consequential|indirect|incidental|punitive|special)\s+damages/i },
          { field: 'exceptions', pattern: /(?:except for|excluding|other than)\s+(.+?)(?:\.|;|\n)/i }
        ]
      },
      'confidentiality': {
        name: 'Confidentiality Clause',
        keywords: ['confidential', 'confidentiality', 'proprietary', 'non-disclosure', 'secret'],
        startPatterns: [
          /(?:CONFIDENTIALITY|Confidentiality|NON-DISCLOSURE|PROPRIETARY)/i,
          /(?:shall keep confidential|maintain confidentiality)/i,
          /(?:Article|Section|Clause)\s+\d+[\.:]\s*Confident/i
        ],
        endPatterns: [
          /(?:^\d+\.\d+[\.:]\s+[A-Z])/m,
          /\n\n(?:[A-Z\s]{5,}:)/,
          /(?:Article|Section|Clause)\s+\d+/i
        ],
        extractors: [
          { field: 'duration', pattern: /(?:for|period of)\s+(\d+)\s*(?:years?|months?)/i },
          { field: 'exceptions', pattern: /(?:except|excluding|does not include)\s+(.+?)(?:\.|;|\n)/i },
          { field: 'return_obligation', pattern: /(return|destroy|delete)\s+(?:all\s+)?(?:confidential|proprietary)/i }
        ]
      },
      'governing_law': {
        name: 'Governing Law',
        keywords: ['governing law', 'jurisdiction', 'venue', 'choice of law', 'disputes'],
        startPatterns: [
          /(?:GOVERNING LAW|Governing Law|JURISDICTION|VENUE)/i,
          /(?:shall be governed by|governed by the laws)/i,
          /(?:Article|Section|Clause)\s+\d+[\.:]\s*(?:Govern|Jurisdict)/i
        ],
        endPatterns: [
          /(?:^\d+\.\d+[\.:]\s+[A-Z])/m,
          /\n\n(?:[A-Z\s]{5,}:)/,
          /(?:Article|Section|Clause)\s+\d+/i
        ],
        extractors: [
          { field: 'jurisdiction', pattern: /(?:laws of|governed by)\s+(?:the\s+)?([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)/i },
          { field: 'venue', pattern: /(?:venue|courts of)\s+(?:the\s+)?([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)/i },
          { field: 'dispute_resolution', pattern: /(arbitration|mediation|litigation)/i }
        ]
      }
    }
  },
  'purchase_order': {
    name: 'Purchase Order',
    clauses: {
      'delivery_terms': {
        name: 'Delivery Terms',
        keywords: ['delivery', 'ship', 'shipment', 'delivery date', 'ship date'],
        startPatterns: [
          /(?:DELIVERY|Delivery|SHIPMENT|Ship Date)/i,
          /(?:Deliver(?:y|ies) (?:to|by|on))/i,
          /(?:Ship.*Date|Delivery.*Date)/i
        ],
        endPatterns: [
          /(?:^\d+\.|\n\n)/,
          /(?:^[A-Z\s]+:)/m
        ],
        extractors: [
          { field: 'delivery_date', pattern: /(?:by|on|before)\s+(\d{1,2}[-\/]\d{1,2}[-\/]\d{2,4})/i },
          { field: 'ship_to', pattern: /(?:ship to|deliver to):?\s*(.+?)(?:\n|$)/i },
          { field: 'shipping_method', pattern: /(ground|air|express|overnight|standard)/i }
        ]
      },
      'pricing': {
        name: 'Pricing',
        keywords: ['price', 'cost', 'unit price', 'total', 'amount'],
        startPatterns: [
          /(?:PRICE|Price|UNIT PRICE|Unit Price|TOTAL)/i,
          /(?:Price:?|Unit Price:?|Total:?)/i
        ],
        endPatterns: [
          /(?:^\d+\.|\n\n)/,
          /(?:^[A-Z\s]+:)/m
        ],
        extractors: [
          { field: 'unit_price', pattern: /(?:unit price|per unit|each):?\s*\$?\s*([\d,]+\.?\d*)/i },
          { field: 'quantity', pattern: /(?:quantity|qty):?\s*(\d+)/i },
          { field: 'total', pattern: /(?:total|amount):?\s*\$?\s*([\d,]+\.?\d*)/i }
        ]
      }
    }
  },
  'invoice': {
    name: 'Invoice',
    clauses: {
      'payment_due': {
        name: 'Payment Due Date',
        keywords: ['due', 'payment due', 'due date', 'payable'],
        startPatterns: [
          /(?:DUE DATE|Due Date|Payment Due|Amount Due)/i,
          /(?:Due:?|Payment Due:?)/i
        ],
        endPatterns: [
          /(?:^\d+\.|\n\n)/,
          /(?:^[A-Z\s]+:)/m
        ],
        extractors: [
          { field: 'due_date', pattern: /(?:due date?|payment due):?\s*(\d{1,2}[-\/]\d{1,2}[-\/]\d{2,4})/i },
          { field: 'amount_due', pattern: /(?:amount due|total due):?\s*\$?\s*([\d,]+\.?\d*)/i },
          { field: 'invoice_number', pattern: /(?:invoice|inv)(?:\s+#|:)?\s*([A-Z0-9\-]+)/i }
        ]
      },
      'line_items': {
        name: 'Line Items',
        keywords: ['item', 'description', 'quantity', 'price'],
        startPatterns: [
          /(?:ITEM|Item|DESCRIPTION|Description)/i,
          /(?:Line.*Item|Item.*Description)/i
        ],
        endPatterns: [
          /(?:^TOTAL|^Subtotal|^Tax)/mi,
          /\n\n/
        ],
        extractors: [
          { field: 'item_count', pattern: /(?:items?|line.*items?)[\s:]*(\d+)/i }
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
  contractType: string = 'supply_agreement',
  documentSource: string = 'unknown'
): ExtractedClause {
  const template = CONTRACT_TEMPLATES[contractType];
  if (!template) {
    logger.warn(`Contract template not found: ${contractType}`);
    return { clauseText: null, extractedFields: {}, confidence: 0, clauseType, documentSource };
  }

  const clausePattern = template.clauses[clauseType];
  if (!clausePattern) {
    logger.warn(`Clause pattern not found: ${clauseType} in ${contractType}`);
    return { clauseText: null, extractedFields: {}, confidence: 0, clauseType, documentSource };
  }

  // Step 1: Find clause boundaries
  let clauseStart = -1;
  let clauseEnd = -1;
  let confidence = 0;

  // Try start patterns (strongest indicators)
  for (const startPattern of clausePattern.startPatterns) {
    const match = contractText.match(startPattern);
    if (match && match.index !== undefined) {
      clauseStart = match.index;
      confidence += 0.35;
      logger.debug(`Found clause start using pattern: ${startPattern}`);
      break;
    }
  }

  if (clauseStart === -1) {
    // Fallback: keyword search (weaker indicator)
    for (const keyword of clausePattern.keywords) {
      const regex = new RegExp(keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const index = contractText.search(regex);
      if (index !== -1) {
        clauseStart = index;
        confidence += 0.15;
        logger.debug(`Found clause start using keyword: ${keyword}`);
        break;
      }
    }
  }

  if (clauseStart === -1) {
    return { clauseText: null, extractedFields: {}, confidence: 0, clauseType, documentSource };
  }

  // Find clause end
  const textAfterStart = contractText.substring(clauseStart);
  for (const endPattern of clausePattern.endPatterns) {
    const match = textAfterStart.substring(Math.min(50, textAfterStart.length)).match(endPattern);
    if (match && match.index !== undefined) {
      clauseEnd = clauseStart + 50 + match.index;
      confidence += 0.25;
      logger.debug(`Found clause end using pattern: ${endPattern}`);
      break;
    }
  }

  if (clauseEnd === -1 || clauseEnd <= clauseStart) {
    // Fallback: extract next 800 characters
    clauseEnd = Math.min(clauseStart + 800, contractText.length);
    confidence += 0.10;
  }

  const clauseText = contractText.substring(clauseStart, clauseEnd).trim();

  // Step 2: Extract structured fields
  const extractedFields: Record<string, string> = {};
  let fieldsExtracted = 0;
  
  for (const extractor of clausePattern.extractors) {
    const match = clauseText.match(extractor.pattern);
    if (match && match[1]) {
      extractedFields[extractor.field] = match[1].trim();
      fieldsExtracted++;
      confidence += 0.08;
      logger.debug(`Extracted field ${extractor.field}: ${match[1].trim()}`);
    }
  }

  // Bonus confidence if we extracted multiple fields
  if (fieldsExtracted >= 2) {
    confidence += 0.10;
  }

  // Cap confidence at 1.0
  const finalConfidence = Math.min(confidence, 1.0);

  logger.info(`Extracted clause: ${clauseType}, confidence: ${(finalConfidence * 100).toFixed(0)}%`);

  return {
    clauseText,
    extractedFields,
    confidence: finalConfidence,
    clauseType,
    documentSource
  };
}

/**
 * Detect contract type from document text
 */
export function detectContractType(text: string): string {
  const indicators: Record<string, RegExp[]> = {
    'supply_agreement': [
      /SUPPLY AGREEMENT|DISTRIBUTION AGREEMENT|MASTER AGREEMENT/i,
      /(?:supplier|distributor|manufacturer).*(?:agrees?|shall)/i
    ],
    'purchase_order': [
      /PURCHASE ORDER|P\.?O\.?\s+#?|PO NUMBER/i,
      /(?:ordered|purchase|ship to|deliver to)/i
    ],
    'invoice': [
      /INVOICE|BILL|STATEMENT/i,
      /(?:invoice|inv)(?:\s+#|:)?\s*[A-Z0-9]/i,
      /(?:amount due|total due|payment due)/i
    ]
  };

  let maxScore = 0;
  let detectedType = 'supply_agreement';  // default

  for (const [type, patterns] of Object.entries(indicators)) {
    let score = 0;
    for (const pattern of patterns) {
      if (pattern.test(text)) {
        score++;
      }
    }
    if (score > maxScore) {
      maxScore = score;
      detectedType = type;
    }
  }

  logger.debug(`Detected contract type: ${detectedType} (score: ${maxScore})`);
  return detectedType;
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
  const clausePatterns: Record<string, RegExp> = {
    'termination': /terminat(?:ion|e)|cancel(?:lation)?|end.*agreement/i,
    'payment_terms': /payment.*term|invoice|due.*date|net.*days/i,
    'indemnification': /indemni(?:ty|fication)|hold.*harmless/i,
    'warranty': /warrant(?:y|ies)|guarantee/i,
    'exclusivity': /exclusiv(?:e|ity)|non.*compete|sole.*right/i,
    'limitation_liability': /limitation.*liability|damages.*limit/i,
    'confidentiality': /confidential(?:ity)?|non.*disclos|proprietary/i,
    'governing_law': /governing.*law|jurisdiction|venue|choice.*law/i,
    'delivery_terms': /delivery.*term|ship.*date|deliver.*by/i,
    'pricing': /price|pricing|unit.*price|cost/i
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
  const enhancements: ExtractedClause[] = [];
  for (const chunk of chunks) {
    // Auto-detect contract type
    const contractType = detectContractType(chunk.text);
    
    const result = extractClauseWithTemplate(
      chunk.text,
      clauseType,
      contractType,
      chunk.original_file_name || chunk.doc_id
    );
    
    if (result.clauseText && result.confidence > 0.5) {
      enhancements.push(result);
    }
  }

  if (enhancements.length === 0) {
    return slaveResponse;
  }

  // Build enhanced response
  let enhancedResponse = slaveResponse + '\n\n--- ENHANCED WITH TEMPLATE MATCHING ---\n\n';
  
  for (const enhancement of enhancements) {
    enhancedResponse += `## ${enhancement.clauseType.toUpperCase().replace(/_/g, ' ')}\n`;
    enhancedResponse += `**Document:** ${enhancement.documentSource}\n`;
    enhancedResponse += `**Confidence:** ${(enhancement.confidence * 100).toFixed(0)}%\n\n`;
    
    enhancedResponse += `**Clause Text:**\n`;
    const clauseText = enhancement.clauseText || '';
    enhancedResponse += `${clauseText.substring(0, 500)}${clauseText.length > 500 ? '...' : ''}\n\n`;
    
    if (Object.keys(enhancement.extractedFields).length > 0) {
      enhancedResponse += `**Extracted Fields:**\n`;
      for (const [field, value] of Object.entries(enhancement.extractedFields)) {
        enhancedResponse += `- **${field.replace(/_/g, ' ')}:** ${value}\n`;
      }
      enhancedResponse += `\n`;
    }
    
    enhancedResponse += `---\n\n`;
  }

  return enhancedResponse;
}

/**
 * Extract all clauses of a certain type across multiple chunks
 */
export function extractAllClauses(
  chunks: SearchResult[],
  clauseType?: string
): ExtractedClause[] {
  const results: ExtractedClause[] = [];

  for (const chunk of chunks) {
    const contractType = detectContractType(chunk.text);
    const template = CONTRACT_TEMPLATES[contractType];
    
    if (!template) continue;

    // If specific clause type requested, extract only that
    if (clauseType) {
      if (template.clauses[clauseType]) {
        const result = extractClauseWithTemplate(
          chunk.text,
          clauseType,
          contractType,
          chunk.original_file_name || chunk.doc_id
        );
        if (result.clauseText && result.confidence > 0.5) {
          results.push(result);
        }
      }
    } else {
      // Extract all clause types
      for (const clauseName of Object.keys(template.clauses)) {
        const result = extractClauseWithTemplate(
          chunk.text,
          clauseName,
          contractType,
          chunk.original_file_name || chunk.doc_id
        );
        if (result.clauseText && result.confidence > 0.5) {
          results.push(result);
        }
      }
    }
  }

  // Sort by confidence (highest first)
  return results.sort((a, b) => b.confidence - a.confidence);
}

