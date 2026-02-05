import logger from './logger';

/**
 * Get the appropriate S3 bucket based on user role
 * - client: uses AWS_S3_BUCKET_CLIENT
 * - lawyer: uses AWS_S3_BUCKET (default)
 * - admin: uses AWS_S3_BUCKET (default)
 */
export function getS3BucketForRole(userRole?: string): string {
    const defaultBucket = process.env.AWS_S3_BUCKET as string;
    const clientBucket = process.env.AWS_S3_BUCKET_CLIENT as string;

    logger.info('🔍 getS3BucketForRole called:', {
        userRole: userRole || 'undefined',
        defaultBucket,
        clientBucket,
        willUseClientBucket: userRole === 'client'
    });

    if (!userRole) {
        logger.warn('⚠️ No user role provided, using default S3 bucket:', defaultBucket);
        return defaultBucket;
    }

    if (userRole === 'client') {
        const selectedBucket = clientBucket || defaultBucket;
        logger.info(`🪣 Using client S3 bucket for role: ${userRole} → ${selectedBucket}`);
        return selectedBucket;
    }

    logger.info(`🪣 Using default S3 bucket for role: ${userRole} → ${defaultBucket}`);
    return defaultBucket;
}

/**
 * Get the appropriate OpenSearch chunks index based on user role
 * - client: uses OS_CHUNKS_INDEX_CLIENT
 * - lawyer: uses OS_CHUNKS_INDEX (default)
 * - admin: uses OS_CHUNKS_INDEX (default)
 */
export function getChunksIndexForRole(userRole?: string): string {
    const defaultIndex = process.env.OS_CHUNKS_INDEX || 'chunks';
    const clientIndex = process.env.OS_CHUNKS_INDEX_CLIENT || 'chunks-client';

    logger.info('🔍 getChunksIndexForRole called:', {
        userRole: userRole || 'undefined',
        defaultIndex,
        clientIndex,
        willUseClientIndex: userRole === 'client'
    });

    if (!userRole) {
        logger.warn('⚠️ No user role provided, using default chunks index:', defaultIndex);
        return defaultIndex;
    }

    if (userRole === 'client') {
        const selectedIndex = clientIndex || defaultIndex;
        logger.info(`📊 Using client chunks index for role: ${userRole} → ${selectedIndex}`);
        return selectedIndex;
    }

    logger.info(`📊 Using default chunks index for role: ${userRole} → ${defaultIndex}`);
    return defaultIndex;
}

/**
 * Get both S3 bucket and chunks index for a user role
 */
export function getConfigForRole(userRole?: string): {
    bucket: string;
    chunksIndex: string;
} {
    logger.info('🔍 getConfigForRole called with userRole:', userRole || 'undefined');

    const bucket = getS3BucketForRole(userRole);
    const chunksIndex = getChunksIndexForRole(userRole);

    const config = {
        bucket,
        chunksIndex
    };

    logger.info('⚙️ Final role-based configuration:', config);

    return config;
}
