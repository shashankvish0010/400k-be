/**
 * Date validation utilities
 * Validates dates before indexing to prevent OpenSearch errors
 */

/**
 * Check if a date string is valid
 * @param dateStr Date string in various formats (YYYY-MM-DD, etc.)
 * @returns true if valid, false otherwise
 */
export function isValidDate(dateStr: string): boolean {
  if (!dateStr || typeof dateStr !== 'string') {
    return false;
  }

  // Try to parse as date
  const date = new Date(dateStr);
  
  // Check if date is valid
  if (isNaN(date.getTime())) {
    return false;
  }

  // For YYYY-MM-DD format, validate the components match
  const yyyyMmDdPattern = /^(\d{4})-(\d{2})-(\d{2})$/;
  const match = dateStr.match(yyyyMmDdPattern);
  
  if (match) {
    const year = parseInt(match[1], 10);
    const month = parseInt(match[2], 10);
    const day = parseInt(match[3], 10);
    
    // Check if parsed date components match input (catches invalid dates like 2021-02-30)
    if (date.getFullYear() !== year || 
        date.getMonth() + 1 !== month || 
        date.getDate() !== day) {
      return false;
    }
  }

  return true;
}

/**
 * Filter out invalid dates from an array
 * @param dates Array of date strings
 * @returns Array of valid date strings
 */
export function filterValidDates(dates: string[]): string[] {
  if (!Array.isArray(dates)) {
    return [];
  }

  return dates.filter(date => isValidDate(date));
}

