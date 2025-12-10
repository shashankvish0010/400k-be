# Redis Persistence Configuration Guide

## Overview

Redis persistence is **critical** for the queue-based architecture to prevent data loss. Without persistence, if Redis crashes or restarts, all queued jobs and memory data will be lost.

This guide explains how to configure Redis persistence using either **AOF (Append Only File)** or **RDB (Redis Database Backup)**, or both.

---

## Why Persistence is Important

### Without Persistence:
- ❌ Queued jobs lost on Redis restart
- ❌ Memory data lost on Redis restart
- ❌ Up to 15 minutes of data loss (until next cron flush)
- ❌ Service disruption on Redis crashes

### With Persistence:
- ✅ Queued jobs survive Redis restarts
- ✅ Memory data survives Redis restarts
- ✅ Minimal data loss (only in-flight operations)
- ✅ Automatic recovery on restart

---

## Persistence Methods

### 1. AOF (Append Only File) - **RECOMMENDED**

**Best for**: Maximum durability, minimal data loss

**How it works**: Logs every write operation to a file

**Pros**:
- Very durable (logs every write)
- Can recover up to 1 second of data loss (with `appendfsync everysec`)
- Better for production

**Cons**:
- Slightly slower writes
- Larger file size

### 2. RDB (Redis Database Backup) - **FASTER**

**Best for**: Performance, periodic snapshots

**How it works**: Takes periodic snapshots of the database

**Pros**:
- Faster (no write overhead)
- Smaller file size
- Good for backups

**Cons**:
- Can lose data between snapshots
- Less durable than AOF

### 3. Both AOF + RDB - **BEST**

**Best for**: Maximum safety and performance

**How it works**: Combines both methods

**Pros**:
- Maximum durability
- Fast recovery
- Best of both worlds

**Cons**:
- Uses more disk space
- Slightly more complex

---

## Configuration Methods

### Method 1: Redis Configuration File (redis.conf)

**Location**: `/etc/redis/redis.conf` or your Redis installation directory

#### Enable AOF:

```conf
# Enable AOF
appendonly yes

# AOF sync policy:
# - always: sync after every write (safest, slowest)
# - everysec: sync every second (recommended, balanced)
# - no: let OS decide (fastest, less safe)
appendfsync everysec

# AOF file location
appenddirname "appendonlydir"

# Auto-rewrite AOF when it gets too large
auto-aof-rewrite-percentage 100
auto-aof-rewrite-min-size 64mb
```

#### Enable RDB:

```conf
# Enable RDB snapshots
# Format: save <seconds> <keys-changed>
# Save if at least 1 key changed in 900 seconds (15 min)
save 900 1

# Save if at least 10 keys changed in 300 seconds (5 min)
save 300 10

# Save if at least 10000 keys changed in 60 seconds (1 min)
save 60 10000

# RDB file location
dir /var/lib/redis

# Stop writes if background save fails
stop-writes-on-bgsave-error yes

# Compress RDB files
rdbcompression yes
```

#### Recommended Production Configuration:

```conf
# Enable both AOF and RDB
appendonly yes
appendfsync everysec

# RDB snapshots (backup every 15 minutes if 1+ key changed)
save 900 1

# Stop writes on save error (prevent data corruption)
stop-writes-on-bgsave-error yes

# Compression
rdbcompression yes

# File locations
dir /var/lib/redis
appenddirname "appendonlydir"
```

### Method 2: Runtime Configuration (CONFIG SET)

**Note**: Runtime changes are temporary. Use `CONFIG REWRITE` to make them permanent.

#### Enable AOF:

```bash
redis-cli CONFIG SET appendonly yes
redis-cli CONFIG SET appendfsync everysec
redis-cli CONFIG REWRITE  # Save to config file
```

#### Enable RDB:

```bash
redis-cli CONFIG SET save "900 1 300 10 60 10000"
redis-cli CONFIG SET stop-writes-on-bgsave-error yes
redis-cli CONFIG REWRITE  # Save to config file
```

### Method 3: Docker/Container Configuration

#### Docker Compose:

```yaml
version: '3.8'
services:
  redis:
    image: redis:7-alpine
    command: >
      redis-server
      --appendonly yes
      --appendfsync everysec
      --save 900 1
      --save 300 10
      --save 60 10000
      --stop-writes-on-bgsave-error yes
    volumes:
      - redis-data:/data
    ports:
      - "6379:6379"

volumes:
  redis-data:
```

#### Docker Run:

```bash
docker run -d \
  --name redis \
  -p 6379:6379 \
  -v redis-data:/data \
  redis:7-alpine \
  redis-server \
    --appendonly yes \
    --appendfsync everysec \
    --save 900 1 \
    --save 300 10 \
    --save 60 10000 \
    --stop-writes-on-bgsave-error yes
```

### Method 4: Cloud Redis Services

#### AWS ElastiCache:

1. Go to ElastiCache → Redis clusters
2. Create/Modify cluster
3. Under "Advanced Redis settings":
   - Enable "Automatic failover"
   - Enable "Multi-AZ"
   - Set "Backup retention" (enables RDB)
   - Set "Snapshot window"

#### Redis Cloud:

1. Go to your database configuration
2. Enable "Persistence"
3. Choose AOF or RDB
4. Configure sync policy

#### Azure Cache for Redis:

1. Go to your Redis cache
2. Under "Advanced settings"
3. Enable "Persistence"
4. Choose AOF or RDB

---

## Verification

### Check Persistence Status

#### Using Redis CLI:

```bash
# Check AOF status
redis-cli CONFIG GET appendonly
redis-cli CONFIG GET appendfsync

# Check RDB status
redis-cli CONFIG GET save
redis-cli CONFIG GET stop-writes-on-bgsave-error

# Check if persistence files exist
ls -lh /var/lib/redis/appendonlydir/
ls -lh /var/lib/redis/dump.rdb
```

#### Using Health Endpoint:

```bash
# Check persistence health via API
curl http://localhost:5000/health/redis-persistence
```

Response:
```json
{
  "status": "healthy",
  "persistenceEnabled": true,
  "aofEnabled": true,
  "rdbEnabled": true,
  "aofConfig": {
    "appendonly": "yes",
    "appendfsync": "everysec"
  },
  "rdbConfig": {
    "save": ["900", "1", "300", "10", "60", "10000"],
    "stopWritesOnBgSaveError": "yes"
  },
  "timestamp": "2025-12-10T..."
}
```

### Test Persistence

1. **Write some data**:
```bash
redis-cli SET test:key "test value"
redis-cli SET memory:test-session "{\"documents\":[]}"
```

2. **Restart Redis**:
```bash
sudo systemctl restart redis
# or
docker restart redis
```

3. **Verify data survived**:
```bash
redis-cli GET test:key
redis-cli GET memory:test-session
```

If data is still there, persistence is working! ✅

---

## Monitoring

### Automatic Monitoring

The application automatically monitors Redis persistence:

- **Initial check**: On Redis connection
- **Periodic checks**: Every 60 minutes (configurable via `REDIS_PERSISTENCE_CHECK_INTERVAL_MINUTES`)
- **Logs warnings**: If persistence is not enabled

### Manual Monitoring

Check application logs for persistence status:

```bash
# Look for persistence warnings
grep "Redis persistence" logs/app.log

# Check health endpoint
curl http://localhost:5000/health/redis-persistence
```

---

## Troubleshooting

### Issue: Persistence Not Enabled

**Symptoms**:
- Logs show: `⚠️ Redis persistence is NOT enabled!`
- Health endpoint returns `"persistenceEnabled": false`

**Solution**:
1. Follow configuration steps above
2. Restart Redis
3. Verify with health endpoint

### Issue: AOF File Too Large

**Symptoms**:
- Slow Redis performance
- Large disk usage

**Solution**:
```bash
# Manually rewrite AOF
redis-cli BGREWRITEAOF

# Or configure auto-rewrite
redis-cli CONFIG SET auto-aof-rewrite-percentage 100
redis-cli CONFIG SET auto-aof-rewrite-min-size 64mb
```

### Issue: RDB Save Failing

**Symptoms**:
- Logs show: `Background save error`
- Redis stops accepting writes

**Solution**:
1. Check disk space: `df -h`
2. Check Redis logs: `tail -f /var/log/redis/redis-server.log`
3. Fix disk space or permissions
4. Restart Redis

### Issue: Persistence Files Not Found

**Symptoms**:
- No AOF or RDB files in expected location

**Solution**:
1. Check Redis config: `redis-cli CONFIG GET dir`
2. Check file permissions
3. Verify persistence is enabled
4. Check Redis logs for errors

---

## Best Practices

### Production Recommendations:

1. ✅ **Enable both AOF and RDB** for maximum safety
2. ✅ **Use `appendfsync everysec`** for AOF (balanced performance/durability)
3. ✅ **Set RDB snapshots** to save every 15 minutes minimum
4. ✅ **Monitor disk space** - persistence files can grow large
5. ✅ **Backup persistence files** regularly
6. ✅ **Test recovery** - verify data survives restarts
7. ✅ **Use separate disk** for persistence files if possible (better I/O)

### Performance Tuning:

1. **AOF**: Use `everysec` (not `always`) for better performance
2. **RDB**: Adjust save intervals based on write frequency
3. **Compression**: Enable RDB compression to save space
4. **Background saves**: Ensure enough memory for BGSAVE operations

---

## Environment Variables

Add to your `.env` file:

```env
# Redis Persistence Monitoring
REDIS_PERSISTENCE_CHECK_INTERVAL_MINUTES=60  # Check every hour
```

---

## Summary

**Minimum Configuration** (for production):
- ✅ Enable AOF with `appendfsync everysec`
- ✅ Enable RDB with `save 900 1`
- ✅ Monitor via health endpoint
- ✅ Test recovery after configuration

**Recommended Configuration**:
- ✅ Enable both AOF and RDB
- ✅ Use `appendfsync everysec` for AOF
- ✅ Set multiple RDB save intervals
- ✅ Enable compression
- ✅ Monitor disk space
- ✅ Regular backups

For questions or issues, check the application logs and Redis logs for detailed error messages.

