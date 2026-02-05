#!/bin/bash

# PM2 Log Rotation Setup Script
# Run this on your VPS to configure automatic log rotation for PM2 logs

echo "🔧 Setting up PM2 log rotation..."

# Install PM2 log rotate module
echo "📦 Installing pm2-logrotate..."
pm2 install pm2-logrotate

# Wait for installation
sleep 3

# Configure log rotation settings
echo "⚙️ Configuring rotation settings..."

# Max size before rotation (50MB)
pm2 set pm2-logrotate:max_size 50M
echo "✅ Max log size: 50MB"

# Keep logs for 30 days
pm2 set pm2-logrotate:retain 30
echo "✅ Retention: 30 days"

# Compress old logs
pm2 set pm2-logrotate:compress true
echo "✅ Compression: enabled"

# Rotate daily at midnight
pm2 set pm2-logrotate:rotateInterval '0 0 * * *'
echo "✅ Rotation schedule: Daily at midnight"

# Date format for rotated files
pm2 set pm2-logrotate:dateFormat 'YYYY-MM-DD_HH-mm-ss'
echo "✅ Date format configured"

# Rotate module logs too
pm2 set pm2-logrotate:rotateModule true
echo "✅ Module log rotation: enabled"

# Save PM2 configuration
pm2 save
echo "💾 PM2 configuration saved"

# Show current configuration
echo ""
echo "📋 Current PM2 log rotation configuration:"
pm2 conf pm2-logrotate

echo ""
echo "✅ PM2 log rotation setup complete!"
echo ""
echo "📊 Your logs will now:"
echo "  - Rotate when they reach 50MB"
echo "  - Rotate daily at midnight"
echo "  - Keep logs for 30 days"
echo "  - Compress old logs automatically"
echo ""
echo "🔍 To check PM2 logs:"
echo "  pm2 logs"
echo "  pm2 logs lawfirm-api"
echo "  pm2 logs lawfirm-chat-worker"
echo "  pm2 logs lawfirm-sqs-worker"
