#!/bin/bash
# VPS Initial Setup Script
# Installs Node.js, PM2, and Nginx (no DB/Redis needed - using Heroku/Redis URL)

set -e

GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

echo -e "${BLUE}🚀 VPS Setup Script for LawFirm Backend${NC}"
echo "========================================"
echo ""

# Check if running as root
if [ "$EUID" -ne 0 ]; then 
    echo -e "${YELLOW}⚠️  This script should be run as root or with sudo${NC}"
    exit 1
fi

# Update system
echo -e "${BLUE}📦 Updating system packages...${NC}"
apt update && apt upgrade -y

# Install Node.js 18.x
echo ""
echo -e "${BLUE}📦 Installing Node.js 18.x...${NC}"
curl -fsSL https://deb.nodesource.com/setup_18.x | bash -
apt install -y nodejs
echo -e "${GREEN}✅ Node.js installed: $(node --version)${NC}"
echo -e "${GREEN}✅ npm installed: $(npm --version)${NC}"

# Install PM2 globally
echo ""
echo -e "${BLUE}📦 Installing PM2...${NC}"
npm install -g pm2
pm2 --version
echo -e "${GREEN}✅ PM2 installed${NC}"

# Install Nginx
echo ""
echo -e "${BLUE}📦 Installing Nginx...${NC}"
apt install -y nginx
systemctl start nginx
systemctl enable nginx
echo -e "${GREEN}✅ Nginx installed and started${NC}"

# Setup firewall
echo ""
echo -e "${BLUE}🔥 Configuring firewall...${NC}"
ufw allow 22/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw --force enable
echo -e "${GREEN}✅ Firewall configured${NC}"

# Create app directory
echo ""
echo -e "${BLUE}📁 Creating application directory...${NC}"
mkdir -p /var/www/lawfirm-be
chown -R $SUDO_USER:$SUDO_USER /var/www/lawfirm-be
echo -e "${GREEN}✅ Directory created: /var/www/lawfirm-be${NC}"

echo ""
echo -e "${GREEN}✅ VPS setup complete!${NC}"
echo ""
echo -e "${YELLOW}Next steps:${NC}"
echo "1. Clone your repository to /var/www/lawfirm-be"
echo "2. Create .env file in LawFirm-DocsProcessing-Be directory"
echo "3. Run deploy.sh script"
echo "4. Configure Nginx (copy nginx/lawfirm-api.conf to /etc/nginx/sites-available/)"
