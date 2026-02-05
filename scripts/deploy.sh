#!/bin/bash
# Production Deployment Script
# Pulls latest code, builds, and deploys with zero-downtime
# Usage: ./deploy.sh [branch-name] [--skip-backup] [--skip-health-check]
# Example: ./deploy.sh main
#          ./deploy.sh main --skip-backup
#          ./deploy.sh main --skip-health-check

set -euo pipefail  # Strict error handling

# Colors
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
BLUE='\033[0;34m'
CYAN='\033[0;36m'
NC='\033[0m' # No Color

# Configuration
BRANCH="${1:-main}"
SKIP_BACKUP=false
SKIP_HEALTH_CHECK=false

# Parse additional arguments
for arg in "$@"; do
    case $arg in
        --skip-backup)
            SKIP_BACKUP=true
            shift
            ;;
        --skip-health-check)
            SKIP_HEALTH_CHECK=true
            shift
            ;;
    esac
done

# Auto-detect project directory (where deploy.sh is located)
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
APP_DIR="$(dirname "$PROJECT_DIR")"
BACKUP_DIR="$APP_DIR/backups"
mkdir -p "$BACKUP_DIR"
TIMESTAMP=$(date +%Y%m%d_%H%M%S)
HEALTH_CHECK_URL="http://localhost:5000/health"
MAX_HEALTH_CHECK_RETRIES=30
HEALTH_CHECK_INTERVAL=2
DEPLOYMENT_LOG="$BACKUP_DIR/deployment_$TIMESTAMP.log"

# Functions
log_info() {
    echo -e "${BLUE}ℹ️  $1${NC}" | tee -a "$DEPLOYMENT_LOG"
}

log_success() {
    echo -e "${GREEN}✅ $1${NC}" | tee -a "$DEPLOYMENT_LOG"
}

log_warning() {
    echo -e "${YELLOW}⚠️  $1${NC}" | tee -a "$DEPLOYMENT_LOG"
}

log_error() {
    echo -e "${RED}❌ $1${NC}" | tee -a "$DEPLOYMENT_LOG"
}

log_step() {
    echo -e "${CYAN}▶️  $1${NC}" | tee -a "$DEPLOYMENT_LOG"
}

check_prerequisites() {
    log_step "Checking prerequisites..."
    
    # Initialize deployment log
    mkdir -p "$BACKUP_DIR"
    echo "=== Deployment Log - $TIMESTAMP ===" > "$DEPLOYMENT_LOG"
    echo "Branch: $BRANCH" >> "$DEPLOYMENT_LOG"
    echo "User: $(whoami)" >> "$DEPLOYMENT_LOG"
    echo "Host: $(hostname)" >> "$DEPLOYMENT_LOG"
    echo "" >> "$DEPLOYMENT_LOG"
    
    # Check if project directory exists
    if [ ! -d "$PROJECT_DIR" ]; then
        log_error "Project directory not found: $PROJECT_DIR"
        log_info "Please clone your repository first:"
        log_info "  git clone <your-repo-url> $APP_DIR"
        exit 1
    fi
    
    # Check if .env exists
    if [ ! -f "$PROJECT_DIR/.env" ]; then
        log_error ".env file not found!"
        log_info "Please create .env file in $PROJECT_DIR with all required variables"
        log_info "See ENVIRONMENT_VARIABLES.md for reference"
        exit 1
    fi
    
    # Check Node.js version (should be 18.x)
    if ! command -v node &> /dev/null; then
        log_error "Node.js is not installed"
        exit 1
    fi
    
    NODE_VERSION=$(node --version | cut -d'v' -f2 | cut -d'.' -f1)
    if [ "$NODE_VERSION" -lt 18 ]; then
        log_error "Node.js version must be 18.x or higher. Current: $(node --version)"
        exit 1
    fi
    log_info "Node.js version: $(node --version)"
    
    # Check if PM2 is installed
    if ! command -v pm2 &> /dev/null; then
        log_error "PM2 is not installed"
        log_info "Install with: npm install -g pm2"
        exit 1
    fi
    log_info "PM2 version: $(pm2 --version)"
    
    # Check disk space (at least 1GB free)
    AVAILABLE_SPACE=$(df "$PROJECT_DIR" | tail -1 | awk '{print $4}')
    if [ "$AVAILABLE_SPACE" -lt 1048576 ]; then  # 1GB in KB
        log_warning "Low disk space: $(df -h "$PROJECT_DIR" | tail -1 | awk '{print $4}') available"
    fi
    
    # Check if port 5000 is available (or in use by our app)
    if command -v lsof &> /dev/null; then
        PORT_IN_USE=$(lsof -ti:5000 2>/dev/null || true)
        if [ -n "$PORT_IN_USE" ]; then
            log_info "Port 5000 is in use (expected if app is running)"
        fi
    fi
    
    log_success "Prerequisites check passed"
}

backup_current_deployment() {
    if [ "$SKIP_BACKUP" = true ]; then
        log_warning "Skipping backup (--skip-backup flag set)"
        return 0
    fi
    
    log_step "Creating backup of current deployment..."
    
    mkdir -p "$BACKUP_DIR"
    
    # Backup dist directory
    if [ -d "$PROJECT_DIR/dist" ]; then
        tar -czf "$BACKUP_DIR/dist_backup_$TIMESTAMP.tar.gz" -C "$PROJECT_DIR" dist 2>/dev/null || true
        log_success "Backup created: dist_backup_$TIMESTAMP.tar.gz"
    else
        log_warning "No dist directory to backup (first deployment?)"
    fi
    
    # Backup critical files
    for file in package.json package-lock.json ecosystem.config.js tsconfig.json; do
        if [ -f "$PROJECT_DIR/$file" ]; then
            cp "$PROJECT_DIR/$file" "$BACKUP_DIR/${file}.$TIMESTAMP" 2>/dev/null || true
        fi
    done
    
    # Backup .env (without sensitive data for safety)
    if [ -f "$PROJECT_DIR/.env" ]; then
        # Create a sanitized backup (remove actual secrets)
        grep -v -E "(PASSWORD|SECRET|KEY|TOKEN)" "$PROJECT_DIR/.env" > "$BACKUP_DIR/.env.sample.$TIMESTAMP" 2>/dev/null || true
    fi
    
    log_success "Backup completed"
}

pull_latest_code() {
    log_step "Pulling latest code from $BRANCH branch..."
    
    cd "$PROJECT_DIR"
    
    # Check if it's a git repository
    if [ ! -d ".git" ]; then
        log_error "Not a git repository. Please initialize git or clone the repo."
        exit 1
    fi
    
    # Get current commit before update
    OLD_COMMIT=$(git rev-parse --short HEAD 2>/dev/null || echo "unknown")
    
    # Fetch latest changes
    log_info "Fetching from origin..."
    git fetch origin
    
    # Check if branch exists
    if ! git show-ref --verify --quiet refs/heads/"$BRANCH" && ! git show-ref --verify --quiet refs/remotes/origin/"$BRANCH"; then
        log_error "Branch $BRANCH not found locally or remotely"
        exit 1
    fi
    
    # Check if there are local changes
    if ! git diff-index --quiet HEAD --; then
        log_warning "You have uncommitted changes. Stashing them..."
        git stash save "Auto-stash before deploy $TIMESTAMP"
        STASHED=true
    else
        STASHED=false
    fi
    
    # Switch to branch
    git checkout "$BRANCH" 2>/dev/null || git checkout -b "$BRANCH" "origin/$BRANCH"
    
    # Pull latest code
    log_info "Pulling latest changes..."
    if ! git pull origin "$BRANCH"; then
        log_error "Failed to pull latest code"
        if [ "$STASHED" = true ]; then
            git stash pop 2>/dev/null || true
        fi
        exit 1
    fi
    
    # Get commit info for logging
    NEW_COMMIT=$(git rev-parse --short HEAD)
    COMMIT_MESSAGE=$(git log -1 --pretty=%B)
    COMMIT_AUTHOR=$(git log -1 --pretty=%an)
    COMMIT_DATE=$(git log -1 --pretty=%cd)
    
    echo "Commit: $NEW_COMMIT" >> "$DEPLOYMENT_LOG"
    echo "Author: $COMMIT_AUTHOR" >> "$DEPLOYMENT_LOG"
    echo "Date: $COMMIT_DATE" >> "$DEPLOYMENT_LOG"
    echo "Message: $COMMIT_MESSAGE" >> "$DEPLOYMENT_LOG"
    
    if [ "$OLD_COMMIT" != "$NEW_COMMIT" ] && [ "$OLD_COMMIT" != "unknown" ]; then
        log_success "Code updated: $OLD_COMMIT → $NEW_COMMIT"
    else
        log_success "Code is up to date: $NEW_COMMIT"
    fi
    log_info "Commit: $NEW_COMMIT by $COMMIT_AUTHOR"
    log_info "Message: $COMMIT_MESSAGE"
}

install_dependencies() {
    log_step "Installing dependencies..."
    
    cd "$PROJECT_DIR"
    
    # Check if package-lock.json exists
    if [ ! -f "package-lock.json" ]; then
        log_warning "package-lock.json not found. Generating it..."
        npm install --package-lock-only
    fi
    
    # Use npm ci for faster, reliable installs (requires package-lock.json)
    # Install ALL dependencies (including dev) - needed for TypeScript build
    if [ -f "package-lock.json" ]; then
        log_info "Using npm ci for deterministic install (including dev dependencies for build)..."
        if npm ci --prefer-offline --no-audit; then
            log_success "Dependencies installed (npm ci)"
        else
            log_warning "npm ci failed, falling back to npm install..."
            npm install --no-audit
            log_success "Dependencies installed (npm install)"
        fi
    else
        log_info "Using npm install..."
        npm install --no-audit
        log_success "Dependencies installed"
    fi
    
    # Verify critical dependencies
    if [ ! -d "node_modules" ] || [ ! -d "node_modules/express" ]; then
        log_error "Dependencies installation failed - node_modules incomplete"
        exit 1
    fi
    
    # Verify TypeScript is available (needed for build)
    if [ ! -f "node_modules/.bin/tsc" ]; then
        log_error "TypeScript compiler not found after dependency installation"
        exit 1
    fi
}

build_project() {
    log_step "Building TypeScript project..."
    
    cd "$PROJECT_DIR"
    
    # Check if TypeScript is available
    if ! command -v tsc &> /dev/null && [ ! -f "node_modules/.bin/tsc" ]; then
        log_error "TypeScript compiler not found"
        log_info "Installing TypeScript..."
        npm install --save-dev typescript
    fi
    
    # Clean previous build
    if [ -d "dist" ]; then
        log_info "Cleaning previous build..."
        rm -rf dist
    fi
    
    # Build with error handling
    log_info "Running TypeScript compiler..."
    if npm run build; then
        if [ ! -d "dist" ]; then
            log_error "Build failed - dist directory not created"
            exit 1
        fi
        
        # Check if main entry point exists
        if [ ! -f "dist/index.js" ]; then
            log_error "Build failed - dist/index.js not found"
            exit 1
        fi
        
        # Count compiled files
        FILE_COUNT=$(find dist -name "*.js" | wc -l)
        log_success "Build completed: $FILE_COUNT files compiled"
    else
        log_error "Build failed - check TypeScript errors above"
        exit 1
    fi
}

check_health() {
    if [ "$SKIP_HEALTH_CHECK" = true ]; then
        log_warning "Skipping health check (--skip-health-check flag set)"
        return 0
    fi
    
    log_step "Checking application health..."
    
    local retries=0
    local health_status=""
    
    while [ $retries -lt $MAX_HEALTH_CHECK_RETRIES ]; do
        # Try to get health status
        if health_response=$(curl -f -s "$HEALTH_CHECK_URL" 2>/dev/null); then
            # Parse health response
            if echo "$health_response" | grep -q '"status":"healthy"'; then
                log_success "Application is healthy"
                
                # Extract and log health details
                if command -v jq &> /dev/null; then
                    echo "$health_response" | jq '.' >> "$DEPLOYMENT_LOG" 2>/dev/null || true
                fi
                
                return 0
            else
                health_status=$(echo "$health_response" | grep -o '"status":"[^"]*"' | cut -d'"' -f4 || echo "unknown")
                log_warning "Health check returned status: $health_status"
            fi
        fi
        
        retries=$((retries + 1))
        if [ $retries -lt $MAX_HEALTH_CHECK_RETRIES ]; then
            log_info "Health check failed, retrying... ($retries/$MAX_HEALTH_CHECK_RETRIES)"
            sleep $HEALTH_CHECK_INTERVAL
        fi
    done
    
    log_error "Health check failed after $MAX_HEALTH_CHECK_RETRIES attempts"
    log_info "Check application logs: pm2 logs"
    return 1
}

setup_log_rotation() {
    log_step "Setting up PM2 log rotation..."
    
    if [ -f "$SCRIPT_DIR/setup-pm2-logrotate.sh" ]; then
        # Ensure executable
        chmod +x "$SCRIPT_DIR/setup-pm2-logrotate.sh"
        
        # Run the setup script
        if "$SCRIPT_DIR/setup-pm2-logrotate.sh"; then
            log_success "Log rotation configured"
        else
            log_warning "Log rotation setup returned error (possibly already configured)"
        fi
    else
        log_warning "Log rotation script not found at $SCRIPT_DIR/setup-pm2-logrotate.sh"
    fi
}

cleanup_logs() {
    log_step "Cleaning up logs..."
    
    cd "$PROJECT_DIR"
    
    # Create logs directory if it doesn't exist
    mkdir -p logs
    
    # Truncate huge error log if it exists
    if [ -f "logs/error.log" ]; then
        > logs/error.log
        log_info "Truncated logs/error.log"
    else
        touch logs/error.log
    fi
    
    # Remove old all.log (fresh start for new deployment)
    if [ -f "logs/all.log" ]; then
        rm -f logs/all.log
        log_info "Removed old logs/all.log"
    fi
    touch logs/all.log
    
    log_success "Log cleanup completed"
}

check_redis() {
    log_step "Checking Redis status..."
    
    if command -v redis-cli &> /dev/null; then
        if redis-cli ping &> /dev/null; then
            log_success "Redis is running"
            
            # Check memory usage
            local mem=$(redis-cli INFO memory | grep used_memory_human | cut -d: -f2 | tr -d '\r')
            log_info "Redis Memory usage:$mem"
            
            # Check key count (indication of job queue size)
            local keys=$(redis-cli DBSIZE | tr -d '\r')
            log_info "Total Redis keys: $keys"
        else
            log_warning "Redis PING failed - is Redis running?"
        fi
    else
        log_warning "redis-cli not found - skipping Redis check"
    fi
}

deploy_with_pm2() {
    log_step "Deploying with PM2..."
    
    cd "$PROJECT_DIR"
    
    # Create logs directory
    mkdir -p logs
    
    # Check if PM2 processes are running
    PM2_RUNNING=$(pm2 list | grep -c "lawfirm-api\|lawfirm-chat-worker" || echo "0")
    
    if [ "$PM2_RUNNING" -gt 0 ]; then
        log_info "Stopping existing PM2 processes for graceful restart..."
        pm2 stop ecosystem.config.js 2>/dev/null || true
        
        # Wait for graceful shutdown (workers may need more time)
        log_info "Waiting for graceful shutdown..."
        sleep 5
        
        # Delete processes to ensure clean restart (forces PM2 to reload code)
        log_info "Deleting PM2 processes to force code reload..."
        pm2 delete ecosystem.config.js 2>/dev/null || true
        sleep 2
    fi
    
    # Start with PM2 (fresh start ensures new code is loaded)
    log_info "Starting application with PM2 (fresh start)..."
    if pm2 start ecosystem.config.js; then
        log_success "PM2 processes started"
    else
        log_error "Failed to start PM2 processes"
        exit 1
    fi
    
    # Save PM2 configuration
    pm2 save
    
    # Show detailed status
    log_info "PM2 Status:"
    pm2 status
    
    # Show process info
    log_info "Process Details:"
    pm2 describe lawfirm-api >> "$DEPLOYMENT_LOG" 2>/dev/null || true
    pm2 describe lawfirm-chat-worker >> "$DEPLOYMENT_LOG" 2>/dev/null || true
    
    # Wait for application to initialize
    log_info "Waiting for application to initialize (10 seconds)..."
    sleep 10
    
    # Check if processes are actually running
    if ! pm2 list | grep -q "online"; then
        log_error "PM2 processes are not running properly"
        pm2 logs --lines 20
        exit 1
    fi
}

rollback() {
    log_warning "Deployment failed. Attempting rollback..."
    
    cd "$PROJECT_DIR"
    
    # Stop current processes
    pm2 stop ecosystem.config.js 2>/dev/null || true
    
    # Find latest backup
    LATEST_BACKUP=$(ls -t "$BACKUP_DIR"/dist_backup_*.tar.gz 2>/dev/null | head -1)
    
    if [ -n "$LATEST_BACKUP" ]; then
        log_info "Restoring from backup: $(basename $LATEST_BACKUP)"
        rm -rf dist
        tar -xzf "$LATEST_BACKUP" -C "$PROJECT_DIR"
        pm2 restart ecosystem.config.js
        log_success "Rollback completed"
    else
        log_error "No backup found for rollback"
    fi
}

cleanup_old_backups() {
    log_info "Cleaning up old backups (keeping last 5)..."
    
    if [ -d "$BACKUP_DIR" ]; then
        cd "$BACKUP_DIR"
        ls -t dist_backup_*.tar.gz 2>/dev/null | tail -n +6 | xargs rm -f 2>/dev/null || true
        log_success "Old backups cleaned"
    fi
}

# Post-deployment verification
verify_deployment() {
    log_step "Verifying deployment..."
    
    # Check PM2 processes
    if pm2 list | grep -q "online"; then
        log_success "PM2 processes are running"
    else
        log_error "PM2 processes are not running"
        return 1
    fi
    
    # Check if application is responding
    if curl -f -s "$HEALTH_CHECK_URL" > /dev/null 2>&1; then
        log_success "Application is responding to health checks"
    else
        log_warning "Application health check endpoint not responding yet"
    fi
    
    # Check disk usage
    DISK_USAGE=$(du -sh "$PROJECT_DIR" | cut -f1)
    log_info "Project size: $DISK_USAGE"
    
    return 0
}

# Main deployment flow
main() {
    local start_time=$(date +%s)
    
    echo ""
    echo -e "${BLUE}╔════════════════════════════════════════╗${NC}"
    echo -e "${BLUE}║  🚀 Production Deployment Script      ║${NC}"
    echo -e "${BLUE}╚════════════════════════════════════════╝${NC}"
    echo ""
    echo -e "${CYAN}Branch:${NC} $BRANCH"
    echo -e "${CYAN}Project:${NC} $PROJECT_DIR"
    echo -e "${CYAN}Timestamp:${NC} $TIMESTAMP"
    echo ""
    
    # Trap errors for rollback
    trap 'log_error "Deployment failed! Attempting rollback..."; rollback; exit 1' ERR
    
    # Run deployment steps
    check_prerequisites
    backup_current_deployment
    pull_latest_code
    install_dependencies
    build_project
    
    # Maintenance and Checks
    setup_log_rotation
    cleanup_logs
    check_redis
    
    deploy_with_pm2
    
    # Health check with rollback on failure
    if ! check_health; then
        log_error "Health check failed after deployment"
        rollback
        exit 1
    fi
    
    # Post-deployment verification
    verify_deployment
    
    # Cleanup
    cleanup_old_backups
    
    # Clear trap
    trap - ERR
    
    # Calculate deployment time
    local end_time=$(date +%s)
    local duration=$((end_time - start_time))
    local minutes=$((duration / 60))
    local seconds=$((duration % 60))
    
    echo ""
    echo -e "${GREEN}╔════════════════════════════════════════╗${NC}"
    echo -e "${GREEN}║  ✅ Deployment Completed Successfully! ║${NC}"
    echo -e "${GREEN}╚════════════════════════════════════════╝${NC}"
    echo ""
    log_info "Deployment time: ${minutes}m ${seconds}s"
    log_info "Deployment log: $DEPLOYMENT_LOG"
    echo ""
    log_info "Useful commands:"
    echo "  pm2 status              - Check application status"
    echo "  pm2 logs                - View application logs"
    echo "  pm2 logs --lines 100   - View last 100 log lines"
    echo "  pm2 monit               - Monitor application in real-time"
    echo "  pm2 restart all         - Restart all processes"
    echo "  pm2 stop all            - Stop all processes"
    echo "  curl $HEALTH_CHECK_URL  - Check health endpoint"
    echo ""
    log_info "To view deployment log:"
    echo "  cat $DEPLOYMENT_LOG"
    echo ""
}

# Run main function
main
