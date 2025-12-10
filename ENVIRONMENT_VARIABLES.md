# Environment Variables Configuration

This document lists all the environment variables required for the LawFirm AI Backend project.

## Required Environment Variables

Create a `.env` file in the `backend/` directory with the following variables:

### Server Configuration
```env
NODE_ENV=development
PORT=5000
API_VERSION=v1
```

### Database Configuration
```env
# PostgreSQL Database
DB_URI=postgresql://username:password@localhost:5432/lawfirm_db
DB_HOST=localhost
DB_PORT=5432
DB_USERNAME=your_db_username
DB_PASSWORD=your_db_password
DB_NAME=lawfirm_db
DB_SYNCHRONIZE=false
```

### JWT Authentication
```env
JWT_SECRET=your-super-secret-jwt-key-change-this-in-production
```

### AWS Configuration
```env
AWS_REGION=us-east-1
AWS_ACCESS_KEY_ID=your_aws_access_key_id
AWS_SECRET_ACCESS_KEY=your_aws_secret_access_key

# S3 Configuration
AWS_S3_BUCKET=your-s3-bucket-name
AWS_S3_ACCELERATE=false
```

### SQS Configuration
```env
SQS_QUEUE_URL=https://sqs.us-east-1.amazonaws.com/123456789012/your-queue-name
SQS_REGION=us-east-1
```

### AI Service Configuration
```env
# AI Provider Type (gpt, gemini, or claude) - determines which client to use for chat/response generation
# Default: claude (Claude 4.5 Sonnet)
AI_TYPE=claude

# OpenAI Configuration
OPENAI_API_KEY=your_openai_api_key
OPENAI_BASE_URL=https://api.openai.com/v1
OPENAI_MODEL=gpt-5.1
OPENAI_EMBEDDING_MODEL=text-embedding-3-small
# Note: Embeddings always use GPT regardless of AI_TYPE setting

# Claude (Anthropic) Configuration
# Single key (backward compatible):
CLAUDE_API_KEY=your_claude_api_key

# Multiple keys (for rate limit handling across different organizations):
# IMPORTANT: Claude rate limits are per ORGANIZATION, not per API key.
# Multiple keys from the same organization share the same rate limit.
# To increase throughput, use keys from DIFFERENT organizations.
# Format: comma-separated list
CLAUDE_API_KEYS=key1_from_org1,key2_from_org2,key3_from_org3

# Note: If CLAUDE_API_KEYS is set, it takes precedence over CLAUDE_API_KEY
# If neither is set, the adapter will fail to initialize

CLAUDE_MODEL=claude-sonnet-4-5
CLAUDE_REQUEST_TIMEOUT=150000  # Request timeout in milliseconds (default: 150000 = 2.5 minutes)

# Gemini Configuration
GEMINI_API_KEY=your_gemini_api_key
# For load balancing and higher rate limits, provide multiple comma-separated keys:
# GEMINI_API_KEY=key1,key2,key3  # Keys will be rotated with intelligent rate limiting
# Example: 3 keys = 45 req/min effective limit for gemini-2.5-pro (15 req/min per key)
# System automatically waits if all keys hit rate limit (no 429 errors!)
GEMINI_MODEL=gemini-2.5-flash  # Default: gemini-2.5-flash (fast, 1M context, 65k output)
# Use gemini-2.5-pro for complex multi-step reasoning or high-stakes queries
GEMINI_REQUEST_TIMEOUT=150000  # Request timeout in milliseconds (default: 150000 = 2.5 minutes)
GEMINI_RATE_LIMIT_WINDOW=60000  # Rate limit window in milliseconds (default: 60000 = 1 minute)
GEMINI_MAX_REQUESTS_PER_MINUTE=15  # Max requests per key per window (default: 15 for Pro, 1500 for Flash)

# Hybrid Model Architecture (OpenAI + Gemini)
# Layer 1-2 (OpenAI): Classification, extraction, entity extraction, translation, query analysis
# Layer 3 (Gemini): Master-slave aggregation/synthesis (large context, 1M tokens)
ENABLE_HYBRID_MODEL_ROUTING=true  # Enable hybrid OpenAI (Layer 1-2) + Gemini (Layer 3) architecture (default: true)
DISABLE_COMPRESSION_FOR_GEMINI_MASTERSLAVE=true  # Skip compression when using Gemini for master-slave (trust 1M context window) (default: true)
OPENAI_RETRY_COUNT=3  # Number of retries for OpenAI Layer 1-2 operations before falling back to Gemini (default: 3)

# Layer 1-2 Model Overrides (always use OpenAI for structured tasks)
CLASSIFICATION_MODEL=gpt-4o-mini  # Model for task classification (default: gpt-4o-mini)
OPENAI_TRANSLATION_MODEL=gpt-4o-mini  # Model for query translation (default: gpt-4o-mini)

# ACE Strategy Configuration
# ACE Strategy is automatically used as fallback when task-based RAG finds no context or low quality results
# No configuration needed - always enabled as fallback strategy

# ACE Query Translation
# Enable automatic translation of English queries to Korean in ACE strategy
# When enabled, English queries are translated to Korean before searching for better matching with Korean documents
ENABLE_ACE_QUERY_TRANSLATION=true

# RAG Context Preparation
# Optimizes chunks before sending to LLM by extracting relevant snippets around keywords
# This reduces token usage while preserving critical context
RAG_CHUNK_TOKEN_THRESHOLD=250  # Chunks above this token count will be processed (default: 250)
RAG_CONTEXT_WINDOW_SIZE=400    # Characters before/after keyword to extract (default: 400)
RAG_WINDOW_MERGE_THRESHOLD=50  # Merge windows within this distance in characters (default: 50)
```

### OpenSearch Configuration
```env
OPENSEARCH_URL=https://your-opensearch-domain.us-east-1.es.amazonaws.com
OPENSEARCH_USERNAME=your_opensearch_username
OPENSEARCH_PASSWORD=your_opensearch_password
EMBEDDING_DIM=1536
OS_CHUNKS_INDEX=chunks
OS_DOCS_INDEX=documents

# Exhaustive Retrieval Configuration
# Maximum number of results to retrieve for exhaustive queries (queries requiring "all" results)
# Used when query characteristics indicate exhaustive retrieval is needed
MAX_EXHAUSTIVE_RESULTS=1000
```

### Worker Configuration
```env
# Enable ingestion worker in main process (set to 'true' for single dyno deployment)
INGESTION_WORKER=false

# Worker concurrency settings
MAX_CONCURRENT_PROCESSING=5
MAX_SQS_MESSAGES=10
```

### Text Extraction Configuration
```env
# Enable AWS Textract for advanced text extraction
ENABLE_TEXTRACT=false

# Textract region (defaults to AWS_REGION if not set)
TEXTRACT_REGION=us-east-1
```

**Note:** Hybrid extraction is always enabled with default thresholds (100 chars/page minimum for OCR trigger).

### OCR API Configuration
```env
# External OCR API service configuration
OCR_API_BASE=https://api.eusdr.com
OCR_API_TOKEN=your_ocr_api_token

# OCR job management
OCR_MAX_CONCURRENT_JOBS=7
OCR_MAX_DISK_USAGE_MB=300
OCR_POLL_INTERVAL_MS=10000
```

### Frontend Configuration
```env
# Frontend API URL (for CORS and API calls)
NEXT_PUBLIC_API_URL=http://localhost:5000
```

## Variable Descriptions

| Variable | Description | Required | Default |
|----------|-------------|----------|---------|
| `NODE_ENV` | Environment mode (development/production) | Yes | development |
| `PORT` | Server port | No | 5000 |
| `API_VERSION` | API version | No | v1 |
| `DB_URI` | Complete database connection string | Yes | - |
| `DB_HOST` | Database host | Yes | - |
| `DB_PORT` | Database port | Yes | - |
| `DB_USERNAME` | Database username | Yes | - |
| `DB_PASSWORD` | Database password | Yes | - |
| `DB_NAME` | Database name | Yes | - |
| `DB_SYNCHRONIZE` | Auto-sync database schema | No | false |
| `JWT_SECRET` | Secret key for JWT tokens | Yes | - |
| `AWS_REGION` | AWS region | Yes | - |
| `AWS_ACCESS_KEY_ID` | AWS access key | Yes | - |
| `AWS_SECRET_ACCESS_KEY` | AWS secret key | Yes | - |
| `AWS_S3_BUCKET` | S3 bucket name | Yes | - |
| `AWS_S3_ACCELERATE` | Enable S3 transfer acceleration | No | false |
| `SQS_QUEUE_URL` | SQS queue URL | Yes | - |
| `SQS_REGION` | SQS region | No | AWS_REGION |
| `MAX_CONCURRENT_PROCESSING` | Max concurrent document processing | No | 5 |
| `MAX_SQS_MESSAGES` | Max SQS messages per poll | No | 10 |
| `MAX_CONSECUTIVE_EMPTY_POLLS` | Consecutive empty polls before backoff | No | 10 |
| `MAX_BACKOFF_WAIT_MS` | Max wait time during backoff (ms) | No | 30000 |
| `RESET_POLL_COUNT` | Poll count before reset to prevent memory issues | No | 10000 |
| `AI_TYPE` | AI client type for chat/response generation (gpt/gemini/claude) | No | claude |
| `OPENAI_API_KEY` | OpenAI API key | Yes* | - |
| `OPENAI_BASE_URL` | OpenAI API base URL | No | https://api.openai.com/v1 |
| `OPENAI_MODEL` | OpenAI model | No | gpt-5.1 |
| `OPENAI_EMBEDDING_MODEL` | OpenAI embedding model (always used for embeddings) | No | text-embedding-3-small |
| `CLAUDE_API_KEY` | Anthropic Claude API key | Yes* | - |
| `CLAUDE_MODEL` | Claude model name | No | claude-sonnet-4-5 |
| `CLAUDE_REQUEST_TIMEOUT` | Claude API request timeout in milliseconds | No | 150000 |
| `GEMINI_API_KEY` | Google Gemini API key (comma-separated for load balancing: key1,key2,key3) | Yes* | - |
| `GEMINI_MODEL` | Gemini model name | No | gemini-2.5-flash |
| `GEMINI_REQUEST_TIMEOUT` | Gemini API request timeout in milliseconds | No | 150000 |
| `GEMINI_RATE_LIMIT_WINDOW` | Rate limit sliding window in milliseconds (60000 = 1 minute) | No | 60000 |
| `GEMINI_MAX_REQUESTS_PER_MINUTE` | Max requests per key per window (15 for Pro, 1500 for Flash) | No | 15 |
| `ENABLE_HYBRID_MODEL_ROUTING` | Enable hybrid OpenAI (Layer 1-2) + Gemini (Layer 3) architecture | No | true |
| `DISABLE_COMPRESSION_FOR_GEMINI_MASTERSLAVE` | Skip compression when using Gemini for master-slave (trust 1M context window) | No | true |
| `OPENAI_RETRY_COUNT` | Number of retries for OpenAI Layer 1-2 operations before falling back to Gemini | No | 3 |
| `CLASSIFICATION_MODEL` | Model for task classification (always OpenAI) | No | gpt-4o-mini |
| `OPENAI_TRANSLATION_MODEL` | Model for query translation (always OpenAI) | No | gpt-4o-mini |
| `OPENSEARCH_URL` | OpenSearch cluster URL | Yes | - |
| `OPENSEARCH_USERNAME` | OpenSearch username | No | - |
| `OPENSEARCH_PASSWORD` | OpenSearch password | No | - |
| `EMBEDDING_DIM` | Embedding dimension | No | 1536 |
| `OS_CHUNKS_INDEX` | OpenSearch chunks index name | No | chunks |
| `OS_DOCS_INDEX` | OpenSearch documents index name | No | documents |
| `INGESTION_WORKER` | Enable worker in main process | No | false |
| `MAX_CONCURRENT_PROCESSING` | Max concurrent processing | No | 5 |
| `MAX_SQS_MESSAGES` | Max SQS messages per poll | No | 10 |
| `ENABLE_TEXTRACT` | Enable AWS Textract for OCR | No | false |
| `TEXTRACT_REGION` | AWS region for Textract service | No | AWS_REGION |
| `OCR_API_BASE` | External OCR API base URL | Yes* | https://api.eusdr.com |
| `OCR_API_TOKEN` | OCR API authentication token | Yes* | - |
| `OCR_MAX_CONCURRENT_JOBS` | Maximum concurrent OCR jobs | No | 7 |
| `OCR_MAX_DISK_USAGE_MB` | Maximum disk usage for OCR files (MB) | No | 300 |
| `OCR_POLL_INTERVAL_MS` | Polling interval for OCR jobs (ms) | No | 10000 |
| `NEXT_PUBLIC_API_URL` | Frontend API URL | No | http://localhost:5000 |
| `ENABLE_ACE_QUERY_TRANSLATION` | Enable automatic translation of English queries to Korean in ACE strategy | No | false |

### Cache Configuration (Optional)
```env
# Redis Cache (Optional - for multi-instance deployments)
# If not set, uses in-memory cache (single instance)
REDIS_URL=redis://localhost:6379
# Or for Redis with authentication:
# REDIS_URL=redis://username:password@localhost:6379
# Or for Redis Cloud/ElastiCache:
# REDIS_URL=rediss://your-redis-endpoint:6380
```

| Variable | Description | Required | Default |
|----------|-------------|----------|---------|
| `REDIS_URL` | Redis connection URL for shared cache across instances | No | Uses in-memory cache |
| `REDIS_POOL_SIZE` | Redis connection pool size (for high concurrency) | No | 5 |
| `REDIS_MAX_RETRIES` | Max retry attempts for Redis reconnection | No | 3 |
| `REDIS_PERSISTENCE_CHECK_INTERVAL_MINUTES` | Interval for checking Redis persistence status (minutes) | No | 60 |
| `LOG_HTTP_AGENT_STATS` | Enable HTTP agent connection pool stats logging | No | false |

**Cache Benefits:**
- **In-memory cache**: Fast, suitable for single-instance deployments
- **Redis cache**: Shared cache across multiple instances, 30-50% performance improvement for multi-instance deployments
- Automatic fallback: If Redis is unavailable, falls back to in-memory cache

**⚠️ IMPORTANT: Redis Persistence**
- **Redis persistence (AOF/RDB) is CRITICAL** for queue-based architecture
- Without persistence, queued jobs and memory data will be lost on Redis restart
- See `REDIS_PERSISTENCE.md` for configuration instructions
- Use health endpoint `/health/redis-persistence` to verify persistence is enabled
- Run `scripts/configure-redis-persistence.sh` to configure persistence

*At least one AI provider API key is required (OpenAI, Claude/Anthropic, or Gemini)
*Embeddings always use OpenAI regardless of AI_TYPE setting
*OCR API configuration is required for PDF and image text extraction

## Production Notes

1. **Security**: Change all default values and use strong, unique secrets
2. **Database**: Use connection pooling in production
3. **AWS**: Use IAM roles instead of access keys when possible
4. **JWT**: Use a cryptographically secure random string for JWT_SECRET
5. **Environment**: Set NODE_ENV=production for production deployments
