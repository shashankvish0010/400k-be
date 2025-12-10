/**
 * Prompt Versioning
 * 
 * Tracks versions of all prompts for A/B testing and rollback capability
 */

export const PROMPT_VERSIONS = {
  RAG: "v2.1.0",
  QUERY_TRANSFORMATION: "v1.5.0",
  QUERY_ROUTER: "v1.3.0",
  TASK_PLANNING: "v2.0.0",
  ACE_DIRECT_QUESTION: "v1.2.0",
  ACE_SUB_QUESTIONS: "v1.2.0",
  ENTITY_EXTRACTION: "v1.1.0",
  DOCUMENT_DRAFTING: "v1.0.0",
  SUMMARY: "v1.0.0"
} as const;

/**
 * Get prompt version for logging
 */
export function getPromptVersion(promptName: keyof typeof PROMPT_VERSIONS): string {
  return PROMPT_VERSIONS[promptName] || "v1.0.0";
}

/**
 * Log prompt version usage
 */
export function logPromptVersion(promptName: keyof typeof PROMPT_VERSIONS, logger: any): void {
  const version = getPromptVersion(promptName);
  logger.debug(`Using prompt version: ${promptName} ${version}`);
}


