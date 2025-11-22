/**
 * Document Drafting and Redrafting Prompts
 * Used for creating and modifying legal documents
 */

export const getDraftingPrompt = (
  context: string,
  instructions: string,
  documentsText: string,
  documentType?: string
): string => {
  return `You are an expert legal document drafter. Based on the provided source documents and context, create a new document according to the specifications.

CONTEXT:
${context}

INSTRUCTIONS:
${instructions}

DOCUMENT TYPE: ${documentType || 'General Document'}

SOURCE DOCUMENTS:
${documentsText}

REQUIREMENTS:
1. Create a well-structured document that addresses the specified requirements
2. Use information from the source documents as reference material
3. Maintain professional legal writing standards
4. Ensure the document is coherent and logically organized
5. Include all necessary sections and details
6. Use clear, precise language appropriate for legal documents

Please draft the document now:`;
};

export const getRedraftingPrompt = (
  context: string,
  instructions: string,
  originalDocumentText: string,
  originalDocumentMetadata: { fileName: string },
  referenceDocumentsText: string,
  documentType?: string,
  preserveStructure: boolean = false,
  includeReferences: boolean = false,
  outputFormat: string = 'Markdown'
): string => {
  return `You are an expert legal document redrafter. Based on the original document and the provided context, redraft the document according to the specifications.

CONTEXT:
${context}

INSTRUCTIONS:
${instructions}

DOCUMENT TYPE: ${documentType || 'General Document'}

ORIGINAL DOCUMENT:
--- ${originalDocumentMetadata.fileName} ---
${originalDocumentText}

${referenceDocumentsText ? `REFERENCE DOCUMENTS:
${referenceDocumentsText}` : ''}

REQUIREMENTS:
1. ${preserveStructure ? 'Maintain the original document structure and format' : 'Create a well-structured document that addresses the specified requirements'}
2. Use information from the reference documents as additional context
3. Maintain professional legal writing standards
4. Ensure the document is coherent and logically organized
5. ${includeReferences ? 'Include references to source documents where applicable' : 'Do not include references to source documents'}
6. Output format: ${outputFormat}
7. Clearly indicate what changes were made from the original document

Please redraft the document now:`;
};

