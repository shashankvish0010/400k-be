import logger from '../../utils/logger';
import {
    LegalPersona,
    QueryClassification,
    PersonaSelection
} from './rlmPersonaTypes';
import { QueryClassifier } from './rlmQueryClassifier';

/**
 * Persona Selector - Maps queries to appropriate legal AI personas
 */
export class PersonaSelector {
    /**
     * Select appropriate persona for a query
     */
    static selectPersona(userQuery: string): PersonaSelection {
        // First classify the query
        const classification = QueryClassifier.classify(userQuery);

        // Map complexity to persona
        const persona = this.complexityToPersona(classification.complexity);

        // Generate reasoning for persona selection
        const personaReasoning = this.generatePersonaReasoning(persona, classification);

        logger.info('👤 Persona selected', {
            persona,
            queryType: classification.queryType,
            complexity: classification.complexity
        });

        return {
            persona,
            queryClassification: classification,
            personaReasoning
        };
    }

    /**
     * Map complexity level to persona
     */
    private static complexityToPersona(complexity: 1 | 2 | 3 | 4): LegalPersona {
        switch (complexity) {
            case 1:
                return LegalPersona.PARALEGAL;
            case 2:
                return LegalPersona.LEGAL_ANALYST;
            case 3:
                return LegalPersona.SENIOR_LAWYER;
            case 4:
                return LegalPersona.LEGAL_RESEARCHER;
            default:
                return LegalPersona.PARALEGAL;
        }
    }

    /**
     * Generate reasoning for persona selection
     */
    private static generatePersonaReasoning(
        persona: LegalPersona,
        classification: QueryClassification
    ): string {
        const personaDescription = {
            [LegalPersona.PARALEGAL]: 'handles straightforward document retrieval and basic extraction',
            [LegalPersona.LEGAL_ANALYST]: 'performs structured data extraction and pattern recognition',
            [LegalPersona.SENIOR_LAWYER]: 'conducts complex analysis with cross-document reasoning',
            [LegalPersona.LEGAL_RESEARCHER]: 'executes comprehensive research and meta-analysis'
        }[persona];

        return `Selected ${persona} (L${classification.complexity}) - ${personaDescription}. ${classification.reasoning}`;
    }
}
