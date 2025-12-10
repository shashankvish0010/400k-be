/**
 * Discovery Compliance Tracker
 * 
 * Tracks discovery requests, productions, objections, and deadlines
 * Monitors compliance and identifies gaps in discovery responses
 * Designed for Category 6 queries: Discovery-related questions
 * 
 * Target Accuracy: 90%+ (up from 75%)
 */

import { SearchResult } from '../services/searchService';
import logger from '../utils/logger';

export interface DiscoveryRequest {
  id: string;
  requestType: 'interrogatories' | 'RFP' | 'RFA' | 'deposition' | 'subpoena' | 'other';
  requestNumber?: string;
  requestingParty: string;
  respondingParty: string;
  subject: string;
  dateRequested: string | null;
  dueDate: string | null;
  status: 'outstanding' | 'responded' | 'objected' | 'partially_responded' | 'overdue';
  documentSource: string;
  extractedText: string;
  confidence: number;
}

export interface DiscoveryResponse {
  id: string;
  requestId: string;
  responseType: 'answer' | 'production' | 'objection' | 'supplemental';
  responseDate: string | null;
  responseParty: string;
  summary: string;
  documentsProduced?: number;
  objections?: string[];
  documentSource: string;
  extractedText: string;
  confidence: number;
}

export interface DiscoveryDeadline {
  id: string;
  deadlineType: string;
  date: string;
  description: string;
  status: 'upcoming' | 'passed' | 'met' | 'missed';
  relatedRequests: string[];
  documentSource: string;
}

export interface DiscoveryCompliance {
  requests: DiscoveryRequest[];
  responses: DiscoveryResponse[];
  deadlines: DiscoveryDeadline[];
  complianceReport: ComplianceReport;
}

export interface ComplianceReport {
  totalRequests: number;
  respondedRequests: number;
  outstandingRequests: number;
  overdueRequests: number;
  complianceRate: number;
  gaps: ComplianceGap[];
  upcomingDeadlines: DiscoveryDeadline[];
}

export interface ComplianceGap {
  description: string;
  severity: 'high' | 'medium' | 'low';
  affectedRequests: DiscoveryRequest[];
  recommendation: string;
}

/**
 * Discovery request type patterns
 */
const REQUEST_TYPE_PATTERNS: Array<{ type: DiscoveryRequest['requestType']; patterns: RegExp[] }> = [
  {
    type: 'interrogatories',
    patterns: [
      /\bINTERROGATOR(?:Y|IES)\b/i,
      /\b(?:First|Second|Third|Special|Set of)\s+Interrogator(?:y|ies)/i,
    ]
  },
  {
    type: 'RFP',
    patterns: [
      /\bREQUEST FOR PRODUCTION\b/i,
      /\bRFP\b/,
      /\bDOCUMENT REQUEST/i,
      /\bREQUEST.*TO PRODUCE\b/i,
    ]
  },
  {
    type: 'RFA',
    patterns: [
      /\bREQUEST FOR ADMISSION/i,
      /\bRFA\b/,
      /\bADMISSION REQUEST/i,
    ]
  },
  {
    type: 'deposition',
    patterns: [
      /\bDEPOSITION/i,
      /\bNOTICE OF DEPOSITION/i,
      /\bDEPO\b/i,
    ]
  },
  {
    type: 'subpoena',
    patterns: [
      /\bSUBPOENA/i,
      /\bSUBPOENA DUCES TECUM/i,
    ]
  },
];

/**
 * Discovery response type patterns
 */
const RESPONSE_TYPE_PATTERNS: Array<{ type: DiscoveryResponse['responseType']; patterns: RegExp[] }> = [
  {
    type: 'answer',
    patterns: [
      /\bRESPONSE TO INTERROGATOR/i,
      /\bANSWER.*TO.*REQUEST/i,
    ]
  },
  {
    type: 'production',
    patterns: [
      /\bPRODUCTION.*IN RESPONSE/i,
      /\bDOCUMENTS PRODUCED/i,
      /\bBATES.*(?:STAMP|NUMBER)/i,
    ]
  },
  {
    type: 'objection',
    patterns: [
      /\bOBJECT(?:ION|S)\b/i,
      /\bRESPONDENT OBJECTS/i,
    ]
  },
  {
    type: 'supplemental',
    patterns: [
      /\bSUPPLEMENTAL RESPONSE/i,
      /\bAMENDED RESPONSE/i,
    ]
  },
];

/**
 * Request number patterns
 */
const REQUEST_NUMBER_PATTERNS = [
  /\b(?:Interrogatory|Request|RFP|RFA)\s+No\.\s*(\d+)/gi,
  /\b(?:Interrogatory|Request)\s+(\d+)/gi,
  /\b(?:Set\s+(?:One|Two|Three|\d+),\s+)?(?:No\.|Number)\s+(\d+)/gi,
];

/**
 * Date patterns
 */
const DATE_PATTERNS = [
  /\b(\d{1,2}[-\/]\d{1,2}[-\/]\d{4})\b/g,
  /\b((?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},?\s+\d{4})\b/gi,
  /\b(\d{4}-\d{2}-\d{2})\b/g,
];

/**
 * Party name patterns
 */
const PARTY_PATTERNS = [
  /(?:Plaintiff|Defendant|Petitioner|Respondent|Requesting Party|Responding Party)(?:'s?)?/gi,
  /(?:propounded by|served by|from)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,3})/gi,
];

/**
 * Objection patterns
 */
const OBJECTION_PATTERNS = [
  /(?:overly broad|vague|ambiguous|burdensome|oppressive|not reasonably calculated|privileged|work product|attorney-client)/gi,
];

/**
 * Extract discovery request from text
 */
export function extractDiscoveryRequest(
  text: string,
  documentSource: string,
  requestId: string
): DiscoveryRequest | null {
  let confidence = 0.3;
  
  // Identify request type
  let requestType: DiscoveryRequest['requestType'] = 'other';
  for (const { type, patterns } of REQUEST_TYPE_PATTERNS) {
    if (patterns.some(p => p.test(text))) {
      requestType = type;
      confidence += 0.3;
      break;
    }
  }

  if (requestType === 'other' && !/\brequest\b/i.test(text)) {
    return null;  // Not a discovery request
  }

  // Extract request number
  let requestNumber: string | undefined;
  for (const pattern of REQUEST_NUMBER_PATTERNS) {
    pattern.lastIndex = 0;
    const match = pattern.exec(text);
    if (match) {
      requestNumber = match[1];
      confidence += 0.2;
      break;
    }
  }

  // Extract dates
  let dateRequested: string | null = null;
  let dueDate: string | null = null;
  const dateMatches: string[] = [];
  
  for (const pattern of DATE_PATTERNS) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(text)) !== null) {
      dateMatches.push(match[1]);
    }
  }
  
  if (dateMatches.length > 0) {
    dateRequested = dateMatches[0];
    confidence += 0.15;
  }
  if (dateMatches.length > 1) {
    dueDate = dateMatches[dateMatches.length - 1];  // Last date is often due date
    confidence += 0.15;
  }

  // Extract parties
  let requestingParty = 'Unknown';
  let respondingParty = 'Unknown';
  for (const pattern of PARTY_PATTERNS) {
    const matches = text.match(pattern);
    if (matches) {
      requestingParty = matches[0] || 'Unknown';
      if (matches.length > 1 && matches[1]) {
        respondingParty = matches[1];
      }
      break;
    }
  }

  // Determine status
  let status: DiscoveryRequest['status'] = 'outstanding';
  if (/responded|response filed|answer/i.test(text)) {
    status = 'responded';
    confidence += 0.1;
  } else if (/objection/i.test(text)) {
    status = 'objected';
    confidence += 0.1;
  }

  // Extract subject (first line or first sentence)
  const lines = text.split('\n').filter(l => l.trim().length > 10);
  const subject = lines[0] ? lines[0].trim().substring(0, 100) : 'Discovery Request';

  return {
    id: requestId,
    requestType,
    requestNumber,
    requestingParty,
    respondingParty,
    subject,
    dateRequested,
    dueDate,
    status,
    documentSource,
    extractedText: text.substring(0, 500),
    confidence: Math.min(confidence, 1.0)
  };
}

/**
 * Extract discovery response from text
 */
export function extractDiscoveryResponse(
  text: string,
  documentSource: string,
  responseId: string,
  requests: DiscoveryRequest[]
): DiscoveryResponse | null {
  let confidence = 0.3;

  // Identify response type
  let responseType: DiscoveryResponse['responseType'] = 'answer';
  for (const { type, patterns } of RESPONSE_TYPE_PATTERNS) {
    if (patterns.some(p => p.test(text))) {
      responseType = type;
      confidence += 0.3;
      break;
    }
  }

  if (!/\b(?:response|answer|production|objection)\b/i.test(text)) {
    return null;  // Not a discovery response
  }

  // Extract response date
  let responseDate: string | null = null;
  for (const pattern of DATE_PATTERNS) {
    pattern.lastIndex = 0;
    const match = pattern.exec(text);
    if (match) {
      responseDate = match[1];
      confidence += 0.2;
      break;
    }
  }

  // Extract party
  let responseParty = 'Unknown';
  for (const pattern of PARTY_PATTERNS) {
    const matches = text.match(pattern);
    if (matches && matches[0]) {
      responseParty = matches[0];
      break;
    }
  }

  // Extract request number to link to request
  let requestId: string | undefined;
  for (const pattern of REQUEST_NUMBER_PATTERNS) {
    pattern.lastIndex = 0;
    const match = pattern.exec(text);
    if (match) {
      const requestNum = match[1];
      // Find matching request
      const matchingRequest = requests.find(r => r.requestNumber === requestNum);
      if (matchingRequest) {
        requestId = matchingRequest.id;
        confidence += 0.2;
      }
      break;
    }
  }

  // Extract objections if present
  let objections: string[] | undefined;
  if (responseType === 'objection') {
    objections = [];
    const objectionPattern = OBJECTION_PATTERNS[0];
    let match;
    objectionPattern.lastIndex = 0;
    while ((match = objectionPattern.exec(text)) !== null) {
      objections.push(match[0]);
    }
    if (objections.length > 0) {
      confidence += 0.1;
    }
  }

  // Extract documents produced count
  let documentsProduced: number | undefined;
  const docCountMatch = text.match(/(?:produced|provided|attached)\s+(\d+)\s+documents?/i);
  if (docCountMatch) {
    documentsProduced = parseInt(docCountMatch[1], 10);
    confidence += 0.1;
  }

  // Extract summary (first 150 chars)
  const summary = text.trim().substring(0, 150);

  if (!requestId) {
    requestId = 'unknown';
  }

  return {
    id: responseId,
    requestId,
    responseType,
    responseDate,
    responseParty,
    summary,
    documentsProduced,
    objections,
    documentSource,
    extractedText: text.substring(0, 500),
    confidence: Math.min(confidence, 1.0)
  };
}

/**
 * Extract discovery deadline from text
 */
export function extractDiscoveryDeadline(
  text: string,
  documentSource: string,
  deadlineId: string
): DiscoveryDeadline | null {
  // Must mention deadline or due date
  if (!/\b(?:deadline|due|by|on or before)\b/i.test(text)) {
    return null;
  }

  // Extract date
  let date: string | null = null;
  for (const pattern of DATE_PATTERNS) {
    pattern.lastIndex = 0;
    const match = pattern.exec(text);
    if (match) {
      date = match[1];
      break;
    }
  }

  if (!date) {
    return null;  // No date = not a deadline
  }

  // Determine deadline type
  let deadlineType = 'Discovery Deadline';
  if (/interrogator/i.test(text)) {
    deadlineType = 'Interrogatories Due';
  } else if (/production|rfp/i.test(text)) {
    deadlineType = 'Document Production Due';
  } else if (/admission|rfa/i.test(text)) {
    deadlineType = 'Admissions Due';
  } else if (/deposition/i.test(text)) {
    deadlineType = 'Deposition Deadline';
  }

  // Determine status
  const now = new Date();
  let deadlineDate: Date;
  try {
    deadlineDate = new Date(date);
  } catch {
    return null;
  }

  let status: DiscoveryDeadline['status'] = 'upcoming';
  if (deadlineDate < now) {
    status = /met|complied|filed/i.test(text) ? 'met' : 'passed';
  }

  // Extract description
  const description = text.trim().substring(0, 150);

  return {
    id: deadlineId,
    deadlineType,
    date,
    description,
    status,
    relatedRequests: [],  // TODO: link to requests
    documentSource
  };
}

/**
 * Build discovery compliance tracker
 */
export function buildDiscoveryCompliance(chunks: SearchResult[]): DiscoveryCompliance {
  logger.info('Building discovery compliance tracker...');

  const requests: DiscoveryRequest[] = [];
  const responses: DiscoveryResponse[] = [];
  const deadlines: DiscoveryDeadline[] = [];

  let requestId = 0;
  let responseId = 0;
  let deadlineId = 0;

  // Extract from each chunk
  for (const chunk of chunks) {
    const documentSource = chunk.original_file_name || chunk.doc_id;

    // Try to extract request
    const request = extractDiscoveryRequest(chunk.text, documentSource, `req-${++requestId}`);
    if (request && request.confidence > 0.6) {
      requests.push(request);
    }

    // Try to extract response
    const response = extractDiscoveryResponse(chunk.text, documentSource, `resp-${++responseId}`, requests);
    if (response && response.confidence > 0.6) {
      responses.push(response);
    }

    // Try to extract deadline
    const deadline = extractDiscoveryDeadline(chunk.text, documentSource, `deadline-${++deadlineId}`);
    if (deadline) {
      deadlines.push(deadline);
    }
  }

  // Update request statuses based on responses
  for (const response of responses) {
    const request = requests.find(r => r.id === response.requestId);
    if (request) {
      if (response.responseType === 'objection') {
        request.status = 'objected';
      } else if (response.responseType === 'production' || response.responseType === 'answer') {
        request.status = 'responded';
      } else if (response.responseType === 'supplemental') {
        request.status = 'partially_responded';
      }
    }
  }

  // Check for overdue requests
  const now = new Date();
  for (const request of requests) {
    if (request.dueDate && request.status === 'outstanding') {
      try {
        const dueDate = new Date(request.dueDate);
        if (dueDate < now) {
          request.status = 'overdue';
        }
      } catch {
        // Invalid date
      }
    }
  }

  // Generate compliance report
  const complianceReport = generateComplianceReport(requests, responses, deadlines);

  logger.info(`Discovery compliance built: ${requests.length} requests, ${responses.length} responses, ${deadlines.length} deadlines`);

  return {
    requests,
    responses,
    deadlines,
    complianceReport
  };
}

/**
 * Generate compliance report
 */
export function generateComplianceReport(
  requests: DiscoveryRequest[],
  responses: DiscoveryResponse[],
  deadlines: DiscoveryDeadline[]
): ComplianceReport {
  const totalRequests = requests.length;
  const respondedRequests = requests.filter(r => r.status === 'responded').length;
  const outstandingRequests = requests.filter(r => r.status === 'outstanding').length;
  const overdueRequests = requests.filter(r => r.status === 'overdue').length;
  
  const complianceRate = totalRequests > 0 ? (respondedRequests / totalRequests) * 100 : 100;

  // Identify gaps
  const gaps: ComplianceGap[] = [];

  // Gap: Overdue requests
  if (overdueRequests > 0) {
    const overdueReqs = requests.filter(r => r.status === 'overdue');
    gaps.push({
      description: `${overdueRequests} discovery request(s) are overdue`,
      severity: 'high',
      affectedRequests: overdueReqs,
      recommendation: 'Immediately respond to overdue requests or seek extension'
    });
  }

  // Gap: Outstanding requests nearing due date
  const nearingDue = requests.filter(r => {
    if (r.status !== 'outstanding' || !r.dueDate) return false;
    try {
      const dueDate = new Date(r.dueDate);
      const now = new Date();
      const daysUntilDue = (dueDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24);
      return daysUntilDue > 0 && daysUntilDue <= 7;
    } catch {
      return false;
    }
  });

  if (nearingDue.length > 0) {
    gaps.push({
      description: `${nearingDue.length} discovery request(s) due within 7 days`,
      severity: 'medium',
      affectedRequests: nearingDue,
      recommendation: 'Prioritize responses for requests due within one week'
    });
  }

  // Gap: Objected requests without follow-up
  const objectedRequests = requests.filter(r => r.status === 'objected');
  if (objectedRequests.length > 0) {
    gaps.push({
      description: `${objectedRequests.length} discovery request(s) have objections`,
      severity: 'medium',
      affectedRequests: objectedRequests,
      recommendation: 'Meet and confer or file motion to compel for objected requests'
    });
  }

  // Upcoming deadlines
  const now = new Date();
  const upcomingDeadlines = deadlines
    .filter(d => {
      if (d.status !== 'upcoming') return false;
      try {
        const deadlineDate = new Date(d.date);
        const daysUntil = (deadlineDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24);
        return daysUntil > 0 && daysUntil <= 30;
      } catch {
        return false;
      }
    })
    .slice(0, 10);

  return {
    totalRequests,
    respondedRequests,
    outstandingRequests,
    overdueRequests,
    complianceRate,
    gaps,
    upcomingDeadlines
  };
}

/**
 * Format discovery compliance as readable report
 */
export function formatDiscoveryComplianceReport(compliance: DiscoveryCompliance): string {
  let output = '## DISCOVERY COMPLIANCE REPORT\n\n';

  const report = compliance.complianceReport;

  output += '### 📊 Overall Status\n\n';
  output += `**Total Discovery Requests:** ${report.totalRequests}\n`;
  output += `**Responded:** ${report.respondedRequests}\n`;
  output += `**Outstanding:** ${report.outstandingRequests}\n`;
  output += `**Overdue:** ${report.overdueRequests}\n`;
  output += `**Compliance Rate:** ${report.complianceRate.toFixed(1)}%\n\n`;

  // Gaps
  if (report.gaps.length > 0) {
    output += '### ⚠️ Compliance Gaps\n\n';
    for (const gap of report.gaps) {
      const severityEmoji = gap.severity === 'high' ? '🔴' : gap.severity === 'medium' ? '🟡' : '🟢';
      output += `${severityEmoji} **${gap.description}** (${gap.severity.toUpperCase()})\n`;
      output += `   Recommendation: ${gap.recommendation}\n`;
      if (gap.affectedRequests.length <= 3) {
        for (const req of gap.affectedRequests) {
          output += `   - ${req.requestType} ${req.requestNumber || ''}: ${req.subject.substring(0, 60)}\n`;
        }
      }
      output += '\n';
    }
  }

  // Upcoming deadlines
  if (report.upcomingDeadlines.length > 0) {
    output += '### 📅 Upcoming Deadlines (Next 30 Days)\n\n';
    for (const deadline of report.upcomingDeadlines) {
      output += `**${deadline.date}** - ${deadline.deadlineType}\n`;
      output += `  ${deadline.description.substring(0, 100)}\n\n`;
    }
  }

  // Request details
  if (compliance.requests.length > 0) {
    output += '### 📝 Discovery Request Details\n\n';
    for (const request of compliance.requests.slice(0, 10)) {
      const statusEmoji = request.status === 'responded' ? '✅' :
                         request.status === 'overdue' ? '🔴' :
                         request.status === 'objected' ? '⚠️' : '⏳';
      output += `${statusEmoji} **${request.requestType}${request.requestNumber ? ' #' + request.requestNumber : ''}** - ${request.status.toUpperCase()}\n`;
      output += `   Subject: ${request.subject}\n`;
      if (request.dueDate) {
        output += `   Due: ${request.dueDate}\n`;
      }
      output += `   Source: ${request.documentSource}\n\n`;
    }
    if (compliance.requests.length > 10) {
      output += `\n_(Showing 10 of ${compliance.requests.length} total requests)_\n\n`;
    }
  }

  return output;
}

/**
 * Enhance slave response with discovery compliance tracking
 */
export function enhanceSlaveWithDiscoveryTracking(
  query: string,
  slaveResponse: string,
  chunks: SearchResult[]
): string {
  // Check if query is about discovery
  const discoveryKeywords = [
    'discovery', 'interrogator', 'rfp', 'rfa', 'production',
    'request', 'response', 'objection', 'deadline', 'compliance'
  ];

  const isDiscoveryQuery = discoveryKeywords.some(keyword =>
    new RegExp(keyword, 'i').test(query)
  );

  if (!isDiscoveryQuery) {
    return slaveResponse;
  }

  // Build compliance tracker
  const compliance = buildDiscoveryCompliance(chunks);

  if (compliance.requests.length === 0 && compliance.responses.length === 0) {
    return slaveResponse;
  }

  // Add report to response
  const enhancedResponse = slaveResponse + '\n\n--- ENHANCED WITH DISCOVERY COMPLIANCE TRACKING ---\n\n' + formatDiscoveryComplianceReport(compliance);

  return enhancedResponse;
}

/**
 * Detect if query needs discovery compliance tracking
 */
export function needsDiscoveryTracking(query: string): boolean {
  const discoveryPatterns = [
    /discovery.*(?:request|response|deadline)/i,
    /interrogator(?:y|ies)/i,
    /\brfp\b|\brfa\b/i,
    /document.*(?:request|production)/i,
    /(?:outstanding|overdue).*discovery/i,
    /compliance.*discovery/i,
  ];

  return discoveryPatterns.some(pattern => pattern.test(query));
}

