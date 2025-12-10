/**
 * JSON Schema definitions for structured outputs
 */

export const QUERY_SPEC_SCHEMA = {
  type: "object",
  properties: {
    intent: {
      type: "string",
      enum: ["SPECIFIC_CASE_LOOKUP", "COUNTRY_CASES", "TOPIC_SEARCH", "MATTER_SUMMARY", "SIMILAR_CASES", "GENERAL_QA"]
    },
    query_text: { type: "string" },
    parties: {
      type: "array",
      items: { type: "string" }
    },
    case_names: {
      type: "array",
      items: { type: "string" }
    },
    jurisdictions: {
      type: "array",
      items: { type: "string" }
    },
    countries: {
      type: "array",
      items: { type: "string" }
    },
    topics: {
      type: "array",
      items: { type: "string" }
    },
    date_range: {
      type: "object",
      properties: {
        from_year: { type: "number" },
        to_year: { type: "number" },
        from_date: { type: "string" },
        to_date: { type: "string" }
      },
      required: ["from_year", "to_year", "from_date", "to_date"],
      additionalProperties: false
    },
    filters: {
      type: "object",
      properties: {
        must_have_full_text: { type: "boolean" },
        languages: {
          type: "array",
          items: { type: "string" }
        },
        doc_types: {
          type: "array",
          items: { type: "string" }
        },
        file_extensions: {
          type: "array",
          items: { type: "string" }
        }
      },
      required: ["must_have_full_text", "languages", "doc_types", "file_extensions"],
      additionalProperties: false
    },
    similar_to_doc_id: { type: "string" },
    limit: { type: "number" },
    confidence: { type: "number", minimum: 0, maximum: 1 },
    notes: { type: "string" }
  },
  required: ["intent", "query_text", "parties", "case_names", "jurisdictions", "countries", "topics", "date_range", "filters", "similar_to_doc_id", "limit", "confidence", "notes"],
  additionalProperties: false
};

export const ROUTING_DECISION_SCHEMA = {
  type: "object",
  properties: {
    needsExternalRAG: { type: "boolean" },
    needsWebSearch: { type: "boolean" },
    useMemory: { type: "boolean" },
    confidence: { type: "number", minimum: 0, maximum: 1 },
    reasoning: { type: "string" },
    memoryReferences: {
      type: "array",
      items: { type: "string" }
    },
    filterInstructions: { type: "string" }
  },
  required: ["needsExternalRAG", "needsWebSearch", "useMemory", "confidence", "reasoning", "memoryReferences", "filterInstructions"],
  additionalProperties: false
};

export const TASK_PLAN_SCHEMA = {
  type: "object",
  properties: {
    taskType: {
      type: "string",
      enum: ["LISTING", "AGGREGATION", "COMPARISON", "EXTRACTION", "SUMMARIZATION", "LOOKUP", "GENERAL_QA"]
    },
    requiresAggregation: { type: "boolean" },
    requiresMultiStep: { type: "boolean" },
    estimatedComplexity: {
      type: "string",
      enum: ["simple", "medium", "complex"]
    },
    confidence: { type: "number", minimum: 0, maximum: 1 },
    reasoning: { type: "string" },
    subTasks: {
      type: "array",
      items: {
        type: "object",
        properties: {
          step: { type: "number" },
          description: { type: "string" },
          searchQuery: { type: "string" },
          searchStrategy: {
            type: "string",
            enum: ["contextual", "multi-query", "recursive", "adaptive", "hybrid", "ace"]
          },
          extractionNeeded: { type: "boolean" },
          aggregationNeeded: { type: "boolean" },
          dependsOn: {
            type: "array",
            items: { type: "number" }
          }
        },
        required: ["step", "description", "searchQuery", "searchStrategy"],
        additionalProperties: false
      }
    }
  },
  required: ["taskType", "requiresAggregation", "requiresMultiStep", "estimatedComplexity", "confidence", "reasoning"],
  additionalProperties: false
};

export const ACE_DIRECT_QUESTION_SCHEMA = {
  type: "object",
  properties: {
    directQuestion: { type: "string" },
    removedReferences: {
      type: "array",
      items: { type: "string" }
    },
    confidence: { type: "number", minimum: 0, maximum: 1 }
  },
  required: ["directQuestion", "removedReferences", "confidence"],
  additionalProperties: false
};

export const ACE_SUB_QUESTIONS_SCHEMA = {
  type: "object",
  properties: {
    subQuestions: {
      type: "array",
      items: { type: "string" },
      minItems: 2,
      maxItems: 4
    },
    questionTypes: {
      type: "array",
      items: {
        type: "string",
        enum: ["existence-first", "retrieval-focused", "direct-fact", "super-simple"]
      }
    },
    reasoning: { type: "string" }
  },
  required: ["subQuestions", "questionTypes", "reasoning"],
  additionalProperties: false
};

export const ENTITY_EXTRACTION_SCHEMA = {
  type: "object",
  properties: {
    judiciary: {
      type: "array",
      items: { type: "string" }
    },
    parties: {
      type: "array",
      items: { type: "string" }
    },
    dates: {
      type: "array",
      items: { type: "string" }
    },
    jurisdictions: {
      type: "array",
      items: { type: "string" }
    },
    case_names: {
      type: "array",
      items: { type: "string" }
    },
    topics: {
      type: "array",
      items: { type: "string" }
    },
    case_numbers: {
      type: "array",
      items: { type: "string" }
    },
    language: {
      type: "array",
      items: { type: "string" }
    }
  },
  additionalProperties: false
};

export const UNIFIED_ANALYSIS_SCHEMA = {
  type: "object",
  properties: {
    routing: {
      type: "object",
      properties: {
        needsExternalRAG: { type: "boolean" },
        needsWebSearch: { type: "boolean" },
        useMemory: { type: "boolean" },
        confidence: { type: "number", minimum: 0, maximum: 1 },
        reasoning: { type: "string" },
        memoryReferences: {
          type: "array",
          items: { type: "string" }
        },
        filterInstructions: { type: "string" }
      },
      required: ["needsExternalRAG", "needsWebSearch", "useMemory", "confidence", "reasoning", "memoryReferences", "filterInstructions"],
      additionalProperties: false
    },
    querySpec: {
      type: "object",
      properties: {
        intent: {
          type: "string",
          enum: ["SPECIFIC_CASE_LOOKUP", "COUNTRY_CASES", "TOPIC_SEARCH", "MATTER_SUMMARY", "SIMILAR_CASES", "GENERAL_QA"]
        },
        query_text: { type: "string" },
        parties: {
          type: "array",
          items: { type: "string" }
        },
        case_names: {
          type: "array",
          items: { type: "string" }
        },
        jurisdictions: {
          type: "array",
          items: { type: "string" }
        },
        countries: {
          type: "array",
          items: { type: "string" }
        },
        topics: {
          type: "array",
          items: { type: "string" }
        },
        date_range: {
          type: "object",
          properties: {
            from_year: { type: "number" },
            to_year: { type: "number" },
            from_date: { type: "string" },
            to_date: { type: "string" }
          },
          required: ["from_year", "to_year", "from_date", "to_date"],
          additionalProperties: false
        },
        filters: {
          type: "object",
          properties: {
            must_have_full_text: { type: "boolean" },
            languages: {
              type: "array",
              items: { type: "string" }
            },
            doc_types: {
              type: "array",
              items: { type: "string" }
            },
            file_extensions: {
              type: "array",
              items: { type: "string" }
            }
          },
          required: ["must_have_full_text", "languages", "doc_types", "file_extensions"],
          additionalProperties: false
        },
        similar_to_doc_id: { type: "string" },
        limit: { type: "number" },
        confidence: { type: "number", minimum: 0, maximum: 1 },
        notes: { type: "string" }
      },
      required: ["intent", "query_text", "parties", "case_names", "jurisdictions", "countries", "topics", "date_range", "filters", "similar_to_doc_id", "limit", "confidence", "notes"],
      additionalProperties: false
    }
  },
  required: ["routing", "querySpec"],
  additionalProperties: false
};

