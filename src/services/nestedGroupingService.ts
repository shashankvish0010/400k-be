/**
 * Nested Grouping Execution Service
 * 
 * Executes nested grouping strategies for structured data (e.g., PO → Part → Quantity).
 * Supports multi-level hierarchical grouping and aggregations.
 */

import { StructuredLineItem } from './structuredExtractionService';
import { GroupingStrategy } from '../types/extractionSchema';
import logger from '../utils/logger';

/**
 * Nested grouped data structure
 */
export interface NestedGroupedData {
    groups: Array<{
        key: string;  // Primary group key (e.g., PO number)
        value: any;   // Primary group value
        items: any[]; // Items or nested groups
        aggregations?: Record<string, any>;  // Aggregated values
    }>;
    totalItems: number;
    totalGroups: number;
}

/**
 * Execute nested grouping on structured line items
 * 
 * @param lineItems - Array of structured line items
 * @param grouping - Grouping strategy
 * @returns Nested grouped data
 */
export function executeNestedGrouping(
    lineItems: StructuredLineItem[],
    grouping: GroupingStrategy
): NestedGroupedData {
    logger.info('🔄 Executing nested grouping:', {
        totalItems: lineItems.length,
        primaryGroup: grouping.primaryGroup,
        secondaryGroup: grouping.secondaryGroup,
        tertiaryGroup: grouping.tertiaryGroup
    });

    // Group by primary key
    const primaryGroups = groupByKey(lineItems, grouping.primaryGroup);

    // If no secondary grouping, return flat groups
    if (!grouping.secondaryGroup) {
        const groups = Array.from(primaryGroups.entries()).map(([key, items]) => ({
            key: grouping.primaryGroup,
            value: key,
            items,
            aggregations: applyAggregations(items, grouping.aggregation)
        }));

        return {
            groups,
            totalItems: lineItems.length,
            totalGroups: groups.length
        };
    }

    // Apply secondary grouping
    const nestedGroups = Array.from(primaryGroups.entries()).map(([primaryKey, primaryItems]) => {
        const secondaryGroups = groupByKey(primaryItems, grouping.secondaryGroup!);

        // If no tertiary grouping, return two-level nested
        if (!grouping.tertiaryGroup) {
            const items = Array.from(secondaryGroups.entries()).map(([secondaryKey, secondaryItems]) => ({
                key: grouping.secondaryGroup!,
                value: secondaryKey,
                items: secondaryItems,
                aggregations: applyAggregations(secondaryItems, grouping.aggregation)
            }));

            return {
                key: grouping.primaryGroup,
                value: primaryKey,
                items,
                aggregations: applyAggregations(primaryItems, grouping.aggregation)
            };
        }

        // Apply tertiary grouping (three-level nested)
        const items = Array.from(secondaryGroups.entries()).map(([secondaryKey, secondaryItems]) => {
            const tertiaryGroups = groupByKey(secondaryItems, grouping.tertiaryGroup!);

            const tertiaryItems = Array.from(tertiaryGroups.entries()).map(([tertiaryKey, tertiaryItems]) => ({
                key: grouping.tertiaryGroup!,
                value: tertiaryKey,
                items: tertiaryItems,
                aggregations: applyAggregations(tertiaryItems, grouping.aggregation)
            }));

            return {
                key: grouping.secondaryGroup!,
                value: secondaryKey,
                items: tertiaryItems,
                aggregations: applyAggregations(secondaryItems, grouping.aggregation)
            };
        });

        return {
            key: grouping.primaryGroup,
            value: primaryKey,
            items,
            aggregations: applyAggregations(primaryItems, grouping.aggregation)
        };
    });

    return {
        groups: nestedGroups,
        totalItems: lineItems.length,
        totalGroups: primaryGroups.size
    };
}

/**
 * Group items by a specific key field
 */
function groupByKey(
    items: StructuredLineItem[],
    key: string
): Map<string, StructuredLineItem[]> {
    const groups = new Map<string, StructuredLineItem[]>();

    for (const item of items) {
        // Extract key value from item
        let keyValue: string;

        switch (key) {
            case 'invoice':
            case 'invoiceNumber':
                keyValue = item.invoiceNumber || 'Unknown';
                break;
            case 'po':
            case 'poNumber':
                keyValue = item.poNumber || 'Unknown';
                break;
            case 'part':
            case 'partNumber':
                keyValue = item.partNumber || item.specCode || 'Unknown';
                break;
            case 'document':
                keyValue = item.sourceDocId || 'Unknown';
                break;
            case 'manufacturer':
                keyValue = item.manufacturer || 'Unknown';
                break;
            case 'date':
                keyValue = item.deliveryDate || 'Unknown';
                break;
            default:
                keyValue = 'Unknown';
        }

        if (!groups.has(keyValue)) {
            groups.set(keyValue, []);
        }
        groups.get(keyValue)!.push(item);
    }

    return groups;
}

/**
 * Apply aggregations to a group of items
 */
function applyAggregations(
    items: StructuredLineItem[],
    aggregations?: Array<{ field: string; operation: 'sum' | 'count' | 'list' | 'first' | 'last' | 'min' | 'max' }>
): Record<string, any> | undefined {
    if (!aggregations || aggregations.length === 0) {
        return undefined;
    }

    const result: Record<string, any> = {};

    for (const agg of aggregations) {
        const field = agg.field;

        switch (agg.operation) {
            case 'sum':
                result[field] = items.reduce((sum, item) => {
                    const value = getFieldValue(item, field);
                    return sum + (typeof value === 'number' ? value : 0);
                }, 0);
                break;

            case 'count':
                result[`${field}_count`] = items.length;
                break;

            case 'list':
                result[`${field}_list`] = items
                    .map(item => getFieldValue(item, field))
                    .filter(v => v !== null && v !== undefined);
                break;

            case 'first':
                result[`${field}_first`] = items.length > 0 ? getFieldValue(items[0], field) : null;
                break;

            case 'last':
                result[`${field}_last`] = items.length > 0 ? getFieldValue(items[items.length - 1], field) : null;
                break;

            case 'min':
                const minValues = items.map(item => getFieldValue(item, field)).filter(v => typeof v === 'number');
                result[`${field}_min`] = minValues.length > 0 ? Math.min(...minValues as number[]) : null;
                break;

            case 'max':
                const maxValues = items.map(item => getFieldValue(item, field)).filter(v => typeof v === 'number');
                result[`${field}_max`] = maxValues.length > 0 ? Math.max(...maxValues as number[]) : null;
                break;
        }
    }

    return result;
}

/**
 * Get field value from item
 */
function getFieldValue(item: StructuredLineItem, field: string): any {
    switch (field) {
        case 'quantity':
            return item.quantity;
        case 'amount':
        case 'total':
            return item.amount;
        case 'poNumber':
            return item.poNumber;
        case 'invoiceNumber':
            return item.invoiceNumber;
        case 'partNumber':
            return item.partNumber;
        case 'specCode':
            return item.specCode;
        case 'manufacturer':
            return item.manufacturer;
        case 'deliveryDate':
            return item.deliveryDate;
        default:
            return null;
    }
}

/**
 * Format nested grouped data as text
 */
export function formatNestedGroupedData(
    groupedData: NestedGroupedData,
    indentLevel: number = 0
): string {
    const indent = '  '.repeat(indentLevel);
    let output = '';

    for (const group of groupedData.groups) {
        output += `${indent}${group.key}: ${group.value}\n`;

        // Add aggregations if present
        if (group.aggregations) {
            for (const [aggKey, aggValue] of Object.entries(group.aggregations)) {
                output += `${indent}  ${aggKey}: ${aggValue}\n`;
            }
        }

        // Add nested items
        if (Array.isArray(group.items) && group.items.length > 0) {
            if (typeof group.items[0] === 'object' && 'key' in group.items[0]) {
                // Nested groups - recurse
                for (const nestedGroup of group.items) {
                    output += `${indent}  ${nestedGroup.key}: ${nestedGroup.value}\n`;

                    if (nestedGroup.aggregations) {
                        for (const [aggKey, aggValue] of Object.entries(nestedGroup.aggregations)) {
                            output += `${indent}    ${aggKey}: ${aggValue}\n`;
                        }
                    }

                    // Handle third level if exists
                    if (Array.isArray(nestedGroup.items) && nestedGroup.items.length > 0) {
                        if (typeof nestedGroup.items[0] === 'object' && 'key' in nestedGroup.items[0]) {
                            for (const tertiaryGroup of nestedGroup.items) {
                                output += `${indent}    ${tertiaryGroup.key}: ${tertiaryGroup.value}\n`;

                                if (tertiaryGroup.aggregations) {
                                    for (const [aggKey, aggValue] of Object.entries(tertiaryGroup.aggregations)) {
                                        output += `${indent}      ${aggKey}: ${aggValue}\n`;
                                    }
                                }
                            }
                        }
                    }
                }
            } else {
                // Leaf items - just count
                output += `${indent}  Items: ${group.items.length}\n`;
            }
        }

        output += '\n';
    }

    return output;
}
