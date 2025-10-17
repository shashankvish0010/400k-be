-- Migration: Add document attachment fields to chat_sessions table
-- Date: October 2025
-- Description: Adds support for attaching documents to chat sessions

-- Add fields for document attachment
ALTER TABLE chat_sessions 
ADD COLUMN IF NOT EXISTS attached_doc_id VARCHAR(500),
ADD COLUMN IF NOT EXISTS attached_doc_name VARCHAR(500),
ADD COLUMN IF NOT EXISTS attached_doc_s3_key VARCHAR(1000);

-- Create indexes for faster queries
CREATE INDEX IF NOT EXISTS idx_chat_sessions_attached_doc_id 
ON chat_sessions(attached_doc_id);

-- Add comments for documentation
COMMENT ON COLUMN chat_sessions.attached_doc_id IS 'OpenSearch document ID for document attached to this chat session';
COMMENT ON COLUMN chat_sessions.attached_doc_name IS 'Original filename of the attached document';
COMMENT ON COLUMN chat_sessions.attached_doc_s3_key IS 'S3 key for the attached document';

-- Verify migration
SELECT column_name, data_type, character_maximum_length 
FROM information_schema.columns 
WHERE table_name = 'chat_sessions' 
AND column_name IN ('attached_doc_id', 'attached_doc_name', 'attached_doc_s3_key');

