-- Migration: Add active documents tracking to chat_messages table
-- Date: October 2025
-- Description: Tracks which documents were active when each message was sent

-- Add column to track active documents for each message
ALTER TABLE chat_messages 
ADD COLUMN IF NOT EXISTS active_documents JSONB;

-- Create index for faster queries on active documents
CREATE INDEX IF NOT EXISTS idx_chat_messages_active_documents 
ON chat_messages USING GIN (active_documents);

-- Add comment for documentation
COMMENT ON COLUMN chat_messages.active_documents IS 'Array of document IDs that were active when this message was sent';

-- Verify migration
SELECT column_name, data_type, character_maximum_length 
FROM information_schema.columns 
WHERE table_name = 'chat_messages' 
AND column_name = 'active_documents';
