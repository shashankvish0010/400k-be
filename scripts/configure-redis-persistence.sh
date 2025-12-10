#!/bin/bash

# Redis Persistence Configuration Script
# This script helps configure Redis persistence (AOF/RDB) via runtime commands

set -e

REDIS_HOST="${REDIS_HOST:-localhost}"
REDIS_PORT="${REDIS_PORT:-6379}"
REDIS_PASSWORD="${REDIS_PASSWORD:-}"

# Colors for output
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m' # No Color

echo "🔧 Redis Persistence Configuration Script"
echo "=========================================="
echo ""

# Build redis-cli command
if [ -n "$REDIS_PASSWORD" ]; then
    REDIS_CMD="redis-cli -h $REDIS_HOST -p $REDIS_PORT -a $REDIS_PASSWORD"
else
    REDIS_CMD="redis-cli -h $REDIS_HOST -p $REDIS_PORT"
fi

# Test connection
echo "Testing Redis connection..."
if ! $REDIS_CMD PING > /dev/null 2>&1; then
    echo -e "${RED}❌ Failed to connect to Redis${NC}"
    echo "Please check:"
    echo "  - Redis is running"
    echo "  - REDIS_HOST and REDIS_PORT are correct"
    echo "  - REDIS_PASSWORD is set if required"
    exit 1
fi
echo -e "${GREEN}✅ Connected to Redis${NC}"
echo ""

# Check current configuration
echo "Current persistence configuration:"
echo "-----------------------------------"
AOF_ENABLED=$($REDIS_CMD CONFIG GET appendonly | tail -n 1)
AOF_SYNC=$($REDIS_CMD CONFIG GET appendfsync | tail -n 1)
RDB_SAVE=$($REDIS_CMD CONFIG GET save | tail -n 1)

echo "AOF (Append Only File):"
echo "  appendonly: $AOF_ENABLED"
echo "  appendfsync: $AOF_SYNC"
echo ""
echo "RDB (Redis Database Backup):"
echo "  save: $RDB_SAVE"
echo ""

# Ask user what to configure
echo "What would you like to configure?"
echo "1) Enable AOF only (recommended for durability)"
echo "2) Enable RDB only (recommended for performance)"
echo "3) Enable both AOF + RDB (recommended for production)"
echo "4) Check current status only"
read -p "Enter choice [1-4]: " choice

case $choice in
    1)
        echo ""
        echo "Configuring AOF..."
        $REDIS_CMD CONFIG SET appendonly yes
        $REDIS_CMD CONFIG SET appendfsync everysec
        echo -e "${GREEN}✅ AOF enabled${NC}"
        echo ""
        echo "Saving configuration to redis.conf..."
        if $REDIS_CMD CONFIG REWRITE; then
            echo -e "${GREEN}✅ Configuration saved${NC}"
        else
            echo -e "${YELLOW}⚠️  Could not save to config file (may require manual edit)${NC}"
        fi
        ;;
    2)
        echo ""
        echo "Configuring RDB..."
        $REDIS_CMD CONFIG SET save "900 1 300 10 60 10000"
        $REDIS_CMD CONFIG SET stop-writes-on-bgsave-error yes
        echo -e "${GREEN}✅ RDB enabled${NC}"
        echo ""
        echo "Saving configuration to redis.conf..."
        if $REDIS_CMD CONFIG REWRITE; then
            echo -e "${GREEN}✅ Configuration saved${NC}"
        else
            echo -e "${YELLOW}⚠️  Could not save to config file (may require manual edit)${NC}"
        fi
        ;;
    3)
        echo ""
        echo "Configuring AOF + RDB (recommended)..."
        $REDIS_CMD CONFIG SET appendonly yes
        $REDIS_CMD CONFIG SET appendfsync everysec
        $REDIS_CMD CONFIG SET save "900 1 300 10 60 10000"
        $REDIS_CMD CONFIG SET stop-writes-on-bgsave-error yes
        echo -e "${GREEN}✅ AOF + RDB enabled${NC}"
        echo ""
        echo "Saving configuration to redis.conf..."
        if $REDIS_CMD CONFIG REWRITE; then
            echo -e "${GREEN}✅ Configuration saved${NC}"
        else
            echo -e "${YELLOW}⚠️  Could not save to config file (may require manual edit)${NC}"
        fi
        ;;
    4)
        echo ""
        echo "Current status:"
        ;;
    *)
        echo -e "${RED}Invalid choice${NC}"
        exit 1
        ;;
esac

# Verify configuration
echo ""
echo "Verifying configuration..."
echo "-------------------------"
AOF_ENABLED_NEW=$($REDIS_CMD CONFIG GET appendonly | tail -n 1)
AOF_SYNC_NEW=$($REDIS_CMD CONFIG GET appendfsync | tail -n 1)
RDB_SAVE_NEW=$($REDIS_CMD CONFIG GET save | tail -n 1)

echo "AOF:"
echo "  appendonly: $AOF_ENABLED_NEW"
echo "  appendfsync: $AOF_SYNC_NEW"
echo ""
echo "RDB:"
echo "  save: $RDB_SAVE_NEW"
echo ""

# Check if persistence is enabled
if [ "$AOF_ENABLED_NEW" = "yes" ] || [ -n "$RDB_SAVE_NEW" ] && [ "$RDB_SAVE_NEW" != "" ]; then
    echo -e "${GREEN}✅ Persistence is enabled${NC}"
    echo ""
    echo "Next steps:"
    echo "1. Restart Redis to ensure persistence files are created"
    echo "2. Test persistence by writing data, restarting Redis, and verifying data survives"
    echo "3. Monitor via health endpoint: curl http://localhost:5000/health/redis-persistence"
else
    echo -e "${RED}❌ Persistence is NOT enabled${NC}"
    echo ""
    echo "Please configure persistence to prevent data loss."
fi

echo ""
echo "Done!"

