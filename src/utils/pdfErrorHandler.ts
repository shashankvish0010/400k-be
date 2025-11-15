/**
 * Utility functions for handling PDF parsing errors
 * Detects corrupted PDFs and provides consistent error handling
 */

/**
 * Check if an error is related to PDF corruption/parsing issues
 * This is a general check that catches most PDF-related errors without
 * needing to enumerate every specific error type
 */
export function isCorruptedPdfError(error: any): boolean {
  if (!error) return false;
  
  const errorMsg = String(error?.message || error || '').toLowerCase();
  const errorStack = String(error?.stack || '').toLowerCase();
  const errorName = String(error?.name || '').toLowerCase();
  
  // General PDF corruption indicators
  const pdfErrorIndicators = [
    'pdf',
    'xref',
    'flate',
    'encoding',
    'format',
    'corrupt',
    'invalid',
    'parse',
    'structure',
    'getbytes',
    'null',
    'worker.js',
    'pdf.worker',
    'bad',
    'malformed',
    'stream',
    'illegal',
    'character'
  ];
  
  // Check if error message, stack, or name contains any PDF error indicators
  const hasPdfError = pdfErrorIndicators.some(indicator => 
    errorMsg.includes(indicator) || 
    errorStack.includes(indicator) || 
    errorName.includes(indicator)
  );
  
  // Also check for common error types that indicate PDF issues
  const isKnownPdfErrorType = 
    errorName === 'formaterror' ||
    errorName === 'parseerror' ||
    errorName.includes('pdf') ||
    errorName.includes('xref');
  
  return hasPdfError || isKnownPdfErrorType;
}

/**
 * Get a user-friendly error message for corrupted PDF errors
 */
export function getCorruptedPdfMessage(error: any): string {
  const errorMsg = String(error?.message || error || 'Unknown error');
  return `PDF is corrupted and cannot be processed: ${errorMsg.substring(0, 200)}`;
}

