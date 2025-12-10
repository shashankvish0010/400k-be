/**
 * Relationship Graph Module
 * 
 * Maps relationships between entities (people, organizations)
 * Extracts roles, positions, and builds relationship networks
 * Designed for Category 4 queries: Witness/person questions
 * 
 * Target Accuracy: 88%+ (up from 80%)
 */

import { SearchResult } from '../services/searchService';
import logger from '../utils/logger';

export interface Entity {
  id: string;
  name: string;
  type: 'person' | 'organization' | 'role';
  aliases: string[];
  attributes: Record<string, string[]>;
  confidence: number;
  documentSources: string[];
}

export interface Relationship {
  id: string;
  from: Entity;
  to: Entity;
  relationshipType: string;
  description: string;
  evidence: string[];
  documentSources: string[];
  confidence: number;
  temporal?: {
    startDate?: string;
    endDate?: string;
    duration?: string;
  };
}

export interface RelationshipGraph {
  entities: Entity[];
  relationships: Relationship[];
  clusters: EntityCluster[];
}

export interface EntityCluster {
  id: string;
  name: string;
  entities: Entity[];
  centralEntity: Entity;
  description: string;
}

/**
 * Entity name patterns
 */
const PERSON_NAME_PATTERNS = [
  /\b([A-Z][a-z]+(?:\s+[A-Z]\.?)?\s+[A-Z][a-z]+)\b/g,  // John Smith, John A. Smith
  /\b([A-Z][a-z]+\s+[A-Z][a-z]+\s+[A-Z][a-z]+)\b/g,   // John Adam Smith
  /\b(Mr\.|Mrs\.|Ms\.|Dr\.|Prof\.)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\b/gi,  // Mr. Smith
];

const ORGANIZATION_PATTERNS = [
  /\b([A-Z][A-Za-z\s&]+(?:Inc|LLC|Corp|Ltd|Co|Company|Corporation|LLP|LP)\.?)\b/g,
  /\b([A-Z][A-Za-z\s&]+(?:Association|Institute|Foundation|Trust|Partnership))\b/g,
  /\b([A-Z][A-Z\s]+(?:Inc|LLC|Corp|Ltd)\.?)\b/g,  // ALL CAPS company names
];

/**
 * Relationship type patterns
 */
const RELATIONSHIP_PATTERNS: Array<{
  type: string;
  patterns: RegExp[];
  description: string;
}> = [
  {
    type: 'employment',
    patterns: [
      /\b(\w+(?:\s+\w+)?)\s+(?:works? for|employed by|employee of)\s+(\w+(?:\s+\w+)?)/gi,
      /\b(\w+(?:\s+\w+)?),?\s+(?:an? employee|staff member|worker)\s+(?:at|of)\s+(\w+(?:\s+\w+)?)/gi,
      /\b(\w+(?:\s+\w+)?)'s?\s+employer\s+(?:is|was)\s+(\w+(?:\s+\w+)?)/gi,
    ],
    description: 'Employment relationship'
  },
  {
    type: 'ownership',
    patterns: [
      /\b(\w+(?:\s+\w+)?)\s+(?:owns|owned|is owner of|is the owner of)\s+(\w+(?:\s+\w+)?)/gi,
      /\b(\w+(?:\s+\w+)?),?\s+(?:the|an?) owner\s+of\s+(\w+(?:\s+\w+)?)/gi,
    ],
    description: 'Ownership relationship'
  },
  {
    type: 'partnership',
    patterns: [
      /\b(\w+(?:\s+\w+)?)\s+(?:and|&)\s+(\w+(?:\s+\w+)?),?\s+partners/gi,
      /\b(?:partnership|joint venture)\s+between\s+(\w+(?:\s+\w+)?)\s+and\s+(\w+(?:\s+\w+)?)/gi,
    ],
    description: 'Business partnership'
  },
  {
    type: 'family',
    patterns: [
      /\b(\w+(?:\s+\w+)?)'s?\s+(?:wife|husband|spouse|brother|sister|mother|father|son|daughter|parent|child)\s+(?:is|was)?\s*(\w+(?:\s+\w+)?)/gi,
      /\b(\w+(?:\s+\w+)?)\s+(?:and|&)\s+(\w+(?:\s+\w+)?),?\s+(?:married|spouses|husband and wife)/gi,
    ],
    description: 'Family relationship'
  },
  {
    type: 'corporate_role',
    patterns: [
      /\b(\w+(?:\s+\w+)?),?\s+(?:CEO|CFO|COO|CTO|President|Vice President|VP|Director|Manager|Chairman|Secretary|Treasurer)\s+of\s+(\w+(?:\s+\w+)?)/gi,
      /\b(\w+(?:\s+\w+)?)\s+(?:serves as|is|was)\s+(?:the\s+)?(?:CEO|CFO|COO|CTO|President|Vice President|VP|Director|Manager|Chairman)\s+(?:of|at)\s+(\w+(?:\s+\w+)?)/gi,
    ],
    description: 'Corporate officer/director'
  },
  {
    type: 'contractual',
    patterns: [
      /\b(?:contract|agreement|deal)\s+between\s+(\w+(?:\s+\w+)?)\s+and\s+(\w+(?:\s+\w+)?)/gi,
      /\b(\w+(?:\s+\w+)?)\s+(?:entered into|signed|executed)\s+(?:a|an)\s+(?:contract|agreement)\s+with\s+(\w+(?:\s+\w+)?)/gi,
    ],
    description: 'Contractual relationship'
  },
  {
    type: 'vendor_customer',
    patterns: [
      /\b(\w+(?:\s+\w+)?)\s+(?:is|was)\s+(?:a|the)?\s*(?:vendor|supplier|provider)\s+(?:to|for)\s+(\w+(?:\s+\w+)?)/gi,
      /\b(\w+(?:\s+\w+)?)\s+(?:is|was)\s+(?:a|the)?\s*(?:customer|client|buyer)\s+of\s+(\w+(?:\s+\w+)?)/gi,
    ],
    description: 'Vendor-customer relationship'
  },
  {
    type: 'representation',
    patterns: [
      /\b(\w+(?:\s+\w+)?),?\s+(?:attorney|counsel|lawyer|legal representative)\s+for\s+(\w+(?:\s+\w+)?)/gi,
      /\b(\w+(?:\s+\w+)?)\s+(?:is|was)\s+represented by\s+(\w+(?:\s+\w+)?)/gi,
    ],
    description: 'Legal representation'
  },
  {
    type: 'board_member',
    patterns: [
      /\b(\w+(?:\s+\w+)?),?\s+(?:board member|director|trustee)\s+(?:of|at)\s+(\w+(?:\s+\w+)?)/gi,
      /\b(\w+(?:\s+\w+)?)\s+serves on\s+(?:the\s+)?board\s+of\s+(\w+(?:\s+\w+)?)/gi,
    ],
    description: 'Board membership'
  },
  {
    type: 'authorization',
    patterns: [
      /\b(\w+(?:\s+\w+)?)\s+(?:authorized|gave authority to|empowered)\s+(\w+(?:\s+\w+)?)/gi,
      /\b(\w+(?:\s+\w+)?)\s+(?:has|had)\s+authority\s+(?:from|granted by)\s+(\w+(?:\s+\w+)?)/gi,
    ],
    description: 'Authorization/delegation'
  },
];

/**
 * Role/position patterns
 */
const ROLE_PATTERNS = [
  /\b(\w+(?:\s+\w+)?),?\s+(CEO|CFO|COO|CTO|President|Vice President|VP|Director|Manager|Chairman|Secretary|Treasurer|Partner|Member|Attorney|Counsel|Agent|Representative|Owner|Founder|Shareholder)/gi,
  /\b(CEO|CFO|COO|CTO|President|Vice President|VP|Director|Manager|Chairman|Secretary|Treasurer):\s+(\w+(?:\s+\w+)?)/gi,
];

/**
 * Extract entities from text
 */
export function extractEntities(text: string, documentSource: string): Entity[] {
  const entities: Entity[] = [];
  const seenNames = new Set<string>();
  let entityId = 0;

  // Extract person names
  for (const pattern of PERSON_NAME_PATTERNS) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(text)) !== null) {
      const name = match[1] || match[2];
      if (!name || seenNames.has(name.toLowerCase())) continue;
      
      // Filter out common false positives
      if (name.length < 4 || /\b(United States|New York|Los Angeles)\b/i.test(name)) continue;
      
      seenNames.add(name.toLowerCase());
      entities.push({
        id: `entity-${++entityId}`,
        name,
        type: 'person',
        aliases: [],
        attributes: {},
        confidence: 0.75,
        documentSources: [documentSource]
      });
    }
  }

  // Extract organization names
  for (const pattern of ORGANIZATION_PATTERNS) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(text)) !== null) {
      const name = match[1];
      if (!name || seenNames.has(name.toLowerCase())) continue;
      
      seenNames.add(name.toLowerCase());
      entities.push({
        id: `entity-${++entityId}`,
        name,
        type: 'organization',
        aliases: [],
        attributes: {},
        confidence: 0.85,
        documentSources: [documentSource]
      });
    }
  }

  // Extract roles
  for (const pattern of ROLE_PATTERNS) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(text)) !== null) {
      const personName = match[1];
      const role = match[2];
      
      // Find corresponding person entity and add role attribute
      const personEntity = entities.find(e => e.name === personName && e.type === 'person');
      if (personEntity) {
        personEntity.attributes['role'] = personEntity.attributes['role'] || [];
        personEntity.attributes['role'].push(role);
        personEntity.confidence = Math.min(personEntity.confidence + 0.1, 1.0);
      }
    }
  }

  logger.debug(`Extracted ${entities.length} entities from ${documentSource}`);
  return entities;
}

/**
 * Extract relationships from text
 */
export function extractRelationships(
  text: string,
  entities: Entity[],
  documentSource: string
): Relationship[] {
  const relationships: Relationship[] = [];
  let relationshipId = 0;

  for (const { type, patterns, description } of RELATIONSHIP_PATTERNS) {
    for (const pattern of patterns) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(text)) !== null) {
        const name1 = match[1];
        const name2 = match[2];
        
        if (!name1 || !name2) continue;
        
        // Find entities
        const entity1 = entities.find(e => 
          e.name.toLowerCase().includes(name1.toLowerCase()) || 
          name1.toLowerCase().includes(e.name.toLowerCase())
        );
        const entity2 = entities.find(e => 
          e.name.toLowerCase().includes(name2.toLowerCase()) || 
          name2.toLowerCase().includes(e.name.toLowerCase())
        );
        
        if (!entity1 || !entity2 || entity1.id === entity2.id) continue;
        
        // Extract context (surrounding text)
        const matchIndex = match.index!;
        const contextStart = Math.max(0, matchIndex - 100);
        const contextEnd = Math.min(text.length, matchIndex + match[0].length + 100);
        const evidence = text.substring(contextStart, contextEnd).trim();
        
        relationships.push({
          id: `rel-${++relationshipId}`,
          from: entity1,
          to: entity2,
          relationshipType: type,
          description,
          evidence: [evidence],
          documentSources: [documentSource],
          confidence: 0.75
        });
      }
    }
  }

  logger.debug(`Extracted ${relationships.length} relationships from ${documentSource}`);
  return relationships;
}

/**
 * Merge duplicate entities across documents
 */
export function mergeEntities(entities: Entity[]): Entity[] {
  const merged = new Map<string, Entity>();

  for (const entity of entities) {
    const key = entity.name.toLowerCase().trim();
    
    if (merged.has(key)) {
      const existing = merged.get(key)!;
      // Merge attributes
      for (const [attrKey, attrValues] of Object.entries(entity.attributes)) {
        existing.attributes[attrKey] = existing.attributes[attrKey] || [];
        existing.attributes[attrKey].push(...attrValues);
      }
      // Merge document sources
      existing.documentSources.push(...entity.documentSources);
      // Increase confidence
      existing.confidence = Math.min(existing.confidence + 0.05, 1.0);
      // Add aliases if name differs slightly
      if (entity.name !== existing.name && !existing.aliases.includes(entity.name)) {
        existing.aliases.push(entity.name);
      }
    } else {
      merged.set(key, { ...entity });
    }
  }

  return Array.from(merged.values());
}

/**
 * Merge duplicate relationships
 */
export function mergeRelationships(relationships: Relationship[]): Relationship[] {
  const merged = new Map<string, Relationship>();

  for (const rel of relationships) {
    const key = `${rel.from.name}-${rel.relationshipType}-${rel.to.name}`.toLowerCase();
    
    if (merged.has(key)) {
      const existing = merged.get(key)!;
      // Merge evidence
      existing.evidence.push(...rel.evidence);
      // Merge document sources
      existing.documentSources.push(...rel.documentSources);
      // Increase confidence
      existing.confidence = Math.min(existing.confidence + 0.1, 1.0);
    } else {
      merged.set(key, { ...rel });
    }
  }

  return Array.from(merged.values());
}

/**
 * Build relationship graph from document chunks
 */
export function buildRelationshipGraph(chunks: SearchResult[]): RelationshipGraph {
  logger.info('Building relationship graph...');
  
  let allEntities: Entity[] = [];
  let allRelationships: Relationship[] = [];

  // Extract from each chunk
  for (const chunk of chunks) {
    const documentSource = chunk.original_file_name || chunk.doc_id;
    const entities = extractEntities(chunk.text, documentSource);
    allEntities.push(...entities);
    
    const relationships = extractRelationships(chunk.text, entities, documentSource);
    allRelationships.push(...relationships);
  }

  // Merge duplicates
  const mergedEntities = mergeEntities(allEntities);
  const mergedRelationships = mergeRelationships(allRelationships);

  // Update relationship references to merged entities
  for (const rel of mergedRelationships) {
    const fromEntity = mergedEntities.find(e => 
      e.name.toLowerCase() === rel.from.name.toLowerCase()
    );
    const toEntity = mergedEntities.find(e => 
      e.name.toLowerCase() === rel.to.name.toLowerCase()
    );
    if (fromEntity) rel.from = fromEntity;
    if (toEntity) rel.to = toEntity;
  }

  // Build clusters (groups of related entities)
  const clusters = buildEntityClusters(mergedEntities, mergedRelationships);

  logger.info(`Graph built: ${mergedEntities.length} entities, ${mergedRelationships.length} relationships, ${clusters.length} clusters`);

  return {
    entities: mergedEntities,
    relationships: mergedRelationships,
    clusters
  };
}

/**
 * Build entity clusters (groups of closely related entities)
 */
export function buildEntityClusters(
  entities: Entity[],
  relationships: Relationship[]
): EntityCluster[] {
  const clusters: EntityCluster[] = [];
  const visited = new Set<string>();
  let clusterId = 0;

  // Find entities with most relationships (central entities)
  const entityRelationshipCount = new Map<string, number>();
  for (const rel of relationships) {
    entityRelationshipCount.set(rel.from.id, (entityRelationshipCount.get(rel.from.id) || 0) + 1);
    entityRelationshipCount.set(rel.to.id, (entityRelationshipCount.get(rel.to.id) || 0) + 1);
  }

  // Sort by relationship count
  const sortedEntities = entities
    .map(e => ({ entity: e, count: entityRelationshipCount.get(e.id) || 0 }))
    .sort((a, b) => b.count - a.count);

  // Build clusters around central entities
  for (const { entity: centralEntity, count } of sortedEntities) {
    if (visited.has(centralEntity.id) || count < 2) continue;

    // Find all entities connected to this central entity
    const connectedEntities: Entity[] = [centralEntity];
    visited.add(centralEntity.id);

    for (const rel of relationships) {
      if (rel.from.id === centralEntity.id && !visited.has(rel.to.id)) {
        connectedEntities.push(rel.to);
        visited.add(rel.to.id);
      } else if (rel.to.id === centralEntity.id && !visited.has(rel.from.id)) {
        connectedEntities.push(rel.from);
        visited.add(rel.from.id);
      }
    }

    if (connectedEntities.length >= 2) {
      clusters.push({
        id: `cluster-${++clusterId}`,
        name: `${centralEntity.name} Network`,
        entities: connectedEntities,
        centralEntity,
        description: `Network of ${connectedEntities.length} entities related to ${centralEntity.name}`
      });
    }
  }

  return clusters;
}

/**
 * Find entity by name or alias
 */
export function findEntity(graph: RelationshipGraph, name: string): Entity | null {
  const lowerName = name.toLowerCase();
  return graph.entities.find(e => 
    e.name.toLowerCase() === lowerName ||
    e.aliases.some(alias => alias.toLowerCase() === lowerName)
  ) || null;
}

/**
 * Find all relationships for an entity
 */
export function findEntityRelationships(
  graph: RelationshipGraph,
  entityId: string
): Relationship[] {
  return graph.relationships.filter(rel =>
    rel.from.id === entityId || rel.to.id === entityId
  );
}

/**
 * Format relationship graph as readable text
 */
export function formatRelationshipGraph(graph: RelationshipGraph, focusEntity?: string): string {
  let output = '## RELATIONSHIP GRAPH\n\n';

  if (graph.entities.length === 0) {
    return output + '*No entities or relationships found in documents.*\n';
  }

  output += `**Total Entities:** ${graph.entities.length}\n`;
  output += `**Total Relationships:** ${graph.relationships.length}\n\n`;

  // If focus entity specified, show details for that entity
  if (focusEntity) {
    const entity = findEntity(graph, focusEntity);
    if (entity) {
      output += `### 👤 Focus: ${entity.name}\n\n`;
      output += `**Type:** ${entity.type}\n`;
      
      if (entity.attributes['role'] && entity.attributes['role'].length > 0) {
        output += `**Roles:** ${entity.attributes['role'].join(', ')}\n`;
      }
      
      if (entity.aliases.length > 0) {
        output += `**Aliases:** ${entity.aliases.join(', ')}\n`;
      }
      
      output += `**Confidence:** ${(entity.confidence * 100).toFixed(0)}%\n`;
      output += `**Document Sources:** ${entity.documentSources.length}\n\n`;

      // Show relationships
      const relationships = findEntityRelationships(graph, entity.id);
      if (relationships.length > 0) {
        output += `**Relationships:**\n\n`;
        for (const rel of relationships) {
          const other = rel.from.id === entity.id ? rel.to : rel.from;
          const direction = rel.from.id === entity.id ? '→' : '←';
          output += `- ${direction} **${rel.relationshipType}** with ${other.name}\n`;
          output += `  _${rel.description}_\n`;
          if (rel.evidence.length > 0) {
            output += `  Evidence: "${rel.evidence[0].substring(0, 100)}..."\n`;
          }
          output += `\n`;
        }
      }
    } else {
      output += `*Entity "${focusEntity}" not found in graph.*\n\n`;
    }
  }

  // Show clusters
  if (graph.clusters.length > 0) {
    output += '### 🕸️ Entity Networks\n\n';
    for (const cluster of graph.clusters.slice(0, 5)) {
      output += `**${cluster.name}** (${cluster.entities.length} entities)\n`;
      output += `Central: ${cluster.centralEntity.name}\n`;
      output += `Members: ${cluster.entities.map(e => e.name).join(', ')}\n\n`;
    }
  }

  // Show top entities by relationship count
  const entityRelCount = new Map<string, number>();
  for (const rel of graph.relationships) {
    entityRelCount.set(rel.from.id, (entityRelCount.get(rel.from.id) || 0) + 1);
    entityRelCount.set(rel.to.id, (entityRelCount.get(rel.to.id) || 0) + 1);
  }

  const topEntities = graph.entities
    .map(e => ({ entity: e, relCount: entityRelCount.get(e.id) || 0 }))
    .sort((a, b) => b.relCount - a.relCount)
    .slice(0, 10);

  output += '### 🔝 Most Connected Entities\n\n';
  for (const { entity, relCount } of topEntities) {
    const rolesStr = entity.attributes['role'] ? ` (${entity.attributes['role'].join(', ')})` : '';
    output += `- **${entity.name}**${rolesStr} - ${relCount} relationship(s)\n`;
  }
  output += '\n';

  return output;
}

/**
 * Enhance slave response with relationship analysis
 */
export function enhanceSlaveWithRelationships(
  query: string,
  slaveResponse: string,
  chunks: SearchResult[]
): string {
  // Check if query is about people/entities/relationships
  const relationshipKeywords = [
    'who', 'person', 'people', 'relationship', 'connected',
    'work for', 'employed', 'owner', 'role', 'position', 'title'
  ];

  const isRelationshipQuery = relationshipKeywords.some(keyword =>
    new RegExp(keyword, 'i').test(query)
  );

  if (!isRelationshipQuery) {
    return slaveResponse;
  }

  // Build graph
  const graph = buildRelationshipGraph(chunks);

  if (graph.entities.length === 0) {
    return slaveResponse;
  }

  // Try to find focus entity from query
  const words = query.split(/\s+/);
  let focusEntity: string | undefined;
  for (let i = 0; i < words.length - 1; i++) {
    const candidate = words.slice(i, i + 2).join(' ');
    if (findEntity(graph, candidate)) {
      focusEntity = candidate;
      break;
    }
  }

  // Add graph to response
  const enhancedResponse = slaveResponse + '\n\n--- ENHANCED WITH RELATIONSHIP ANALYSIS ---\n\n' + formatRelationshipGraph(graph, focusEntity);

  return enhancedResponse;
}

/**
 * Detect if query needs relationship analysis
 */
export function needsRelationshipAnalysis(query: string): boolean {
  const relationshipPatterns = [
    /who.*(?:is|was|are|were)/i,
    /(?:relationship|connection)\s+between/i,
    /(?:work(?:s|ed)?\s+for|employ(?:ed|ee|er))/i,
    /(?:owner|founder|partner|director|officer)\s+of/i,
    /(?:role|position|title|job)/i,
  ];

  return relationshipPatterns.some(pattern => pattern.test(query));
}

