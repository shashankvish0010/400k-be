-- Migration: Add document summary fields to upload_items table
-- Date: December 2024
-- Description: Adds support for storing document summaries in the database to avoid timeout errors

-- Add summary-related fields to upload_items table
ALTER TABLE upload_items 
ADD COLUMN IF NOT EXISTS summary TEXT,
ADD COLUMN IF NOT EXISTS summary_status VARCHAR(20) DEFAULT 'pending',
ADD COLUMN IF NOT EXISTS summary_error TEXT,
ADD COLUMN IF NOT EXISTS summary_updated_at TIMESTAMP;

-- Create indexes for faster queries on summary status
CREATE INDEX IF NOT EXISTS idx_upload_items_summary_status 
ON upload_items(summary_status);

CREATE INDEX IF NOT EXISTS idx_upload_items_summary_updated_at 
ON upload_items(summary_updated_at);

-- Add comments for documentation
COMMENT ON COLUMN upload_items.summary IS 'AI-generated summary of the document content';
COMMENT ON COLUMN upload_items.summary_status IS 'Status of summary generation: pending, processing, completed, failed';
COMMENT ON COLUMN upload_items.summary_error IS 'Error message if summary generation failed';
COMMENT ON COLUMN upload_items.summary_updated_at IS 'Timestamp when summary was last updated';

-- Verify migration
SELECT column_name, data_type, character_maximum_length, column_default
FROM information_schema.columns 
WHERE table_name = 'upload_items' 
AND column_name IN ('summary', 'summary_status', 'summary_error', 'summary_updated_at');
