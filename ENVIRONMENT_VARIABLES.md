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
# AI Provider Type (gpt or gemini) - determines which client to use for chat/response generation
AI_TYPE=gpt

# OpenAI Configuration
OPENAI_API_KEY=your_openai_api_key
OPENAI_BASE_URL=https://api.openai.com/v1
OPENAI_MODEL=gpt-4o-mini
OPENAI_EMBEDDING_MODEL=text-embedding-3-small

# Anthropic Configuration
ANTHROPIC_API_KEY=your_anthropic_api_key
ANTHROPIC_BASE_URL=https://api.anthropic.com/v1
ANTHROPIC_MODEL=claude-3-haiku-20240307

# Gemini Configuration
GEMINI_API_KEY=your_gemini_api_key
GEMINI_MODEL=gemini-3-pro-preview
GEMINI_REQUEST_TIMEOUT=150000  # Request timeout in milliseconds (default: 150000 = 2.5 minutes)

# ACE Strategy Configuration
# ACE Strategy is automatically used as fallback when task-based RAG finds no context or low quality results
# No configuration needed - always enabled as fallback strategy

# ACE Query Translation
# Enable automatic translation of English queries to Korean in ACE strategy
# When enabled, English queries are translated to Korean before searching for better matching with Korean documents
ENABLE_ACE_QUERY_TRANSLATION=true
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
| `AI_TYPE` | AI client type for chat/response generation (gpt/gemini) | No | gpt |
| `OPENAI_API_KEY` | OpenAI API key | Yes* | - |
| `OPENAI_BASE_URL` | OpenAI API base URL | No | https://api.openai.com/v1 |
| `OPENAI_MODEL` | OpenAI model | No | gpt-4o-mini |
| `OPENAI_EMBEDDING_MODEL` | OpenAI embedding model | No | text-embedding-3-small |
| `ANTHROPIC_API_KEY` | Anthropic API key | Yes* | - |
| `ANTHROPIC_BASE_URL` | Anthropic API base URL | No | https://api.anthropic.com/v1 |
| `ANTHROPIC_MODEL` | Anthropic model | No | claude-3-haiku-20240307 |
| `GEMINI_API_KEY` | Google Gemini API key | Yes* | - |
| `GEMINI_MODEL` | Gemini model name | No | gemini-3-pro-preview |
| `GEMINI_REQUEST_TIMEOUT` | Gemini API request timeout in milliseconds | No | 150000 |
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

*At least one AI provider API key is required (OpenAI or Anthropic)
*OCR API configuration is required for PDF and image text extraction

## Production Notes

1. **Security**: Change all default values and use strong, unique secrets
2. **Database**: Use connection pooling in production
3. **AWS**: Use IAM roles instead of access keys when possible
4. **JWT**: Use a cryptographically secure random string for JWT_SECRET
5. **Environment**: Set NODE_ENV=production for production deployments
