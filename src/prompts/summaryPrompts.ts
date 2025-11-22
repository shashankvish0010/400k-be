/**
 * Summary Prompts
 * Used for document summarization
 */

export const getSummaryPrompt = (fileName: string, text: string): string => {
  return `Please provide a comprehensive summary of the following document "${fileName}".

Requirements:
- Include key points and main topics
- Highlight important details and findings
- Identify any legal implications if applicable
- Keep the summary concise but informative (2-3 paragraphs)
- Use clear, professional language

Document content:
${text}`;
};

export const getChunkSummaryPrompt = (fileName: string, chunkText: string): string => {
  return `Please provide a summary of this section of the document "${fileName}":

${chunkText}

Requirements:
- Focus on key points from this section
- Keep it concise (1-2 paragraphs)
- Use clear, professional language`;
};

export const getCombinedSummaryPrompt = (chunkSummaries: string[]): string => {
  return `Please create a comprehensive summary by combining these section summaries of a document:

Requirements:
- Create a cohesive, well-structured summary
- Include all key points from each section
- Remove redundancy and overlap
- Maintain 2-3 paragraphs maximum
- Use clear, professional language

Section summaries:
${chunkSummaries.map((summary, index) => `Section ${index + 1}:\n${summary}`).join('\n\n')}`;
};

