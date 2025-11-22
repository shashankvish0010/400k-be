/**
 * Script to replace console.log statements with Winston logger
 * Run with: node scripts/replace-console-logs.js
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const srcDir = path.join(__dirname, '../src');

// Find all TypeScript files
function findTsFiles(dir, fileList = []) {
  const files = fs.readdirSync(dir);
  
  files.forEach(file => {
    const filePath = path.join(dir, file);
    const stat = fs.statSync(filePath);
    
    if (stat.isDirectory() && !filePath.includes('node_modules') && !filePath.includes('dist')) {
      findTsFiles(filePath, fileList);
    } else if (file.endsWith('.ts') || file.endsWith('.tsx')) {
      fileList.push(filePath);
    }
  });
  
  return fileList;
}

const files = findTsFiles(srcDir);
console.log(`Found ${files.length} TypeScript files to process`);

files.forEach(file => {
  let content = fs.readFileSync(file, 'utf8');
  let modified = false;
  
  // Check if file already imports logger
  const hasLoggerImport = content.includes("from '../utils/logger'") || content.includes('from "./utils/logger"') || content.includes("from '../../utils/logger'") || content.includes("from '../../../utils/logger'");
  
  // Add logger import if not present and file has console statements
  if (!hasLoggerImport && (content.includes('console.log') || content.includes('console.error') || content.includes('console.warn') || content.includes('console.info') || content.includes('console.debug'))) {
    // Determine relative path to logger
    const relativePath = path.relative(path.dirname(file), path.join(srcDir, 'utils', 'logger'));
    let importPath = relativePath.replace(/\\/g, '/').replace(/^\.\.\//, '../').replace(/^\.\//, './');
    if (!importPath.startsWith('.')) {
      importPath = './' + importPath;
    }
    
    // Find the last import statement
    const importRegex = /^import .+ from ['"].+['"];?$/gm;
    const imports = content.match(importRegex) || [];
    
    if (imports.length > 0) {
      const lastImport = imports[imports.length - 1];
      const lastImportIndex = content.lastIndexOf(lastImport);
      const insertIndex = lastImportIndex + lastImport.length;
      content = content.slice(0, insertIndex) + `\nimport logger from '${importPath}';` + content.slice(insertIndex);
      modified = true;
    }
  }
  
  // Replace console.log with logger.info (for general info)
  if (content.includes('console.log')) {
    content = content.replace(/console\.log\(/g, 'logger.info(');
    modified = true;
  }
  
  // Replace console.error with logger.error
  if (content.includes('console.error')) {
    content = content.replace(/console\.error\(/g, 'logger.error(');
    modified = true;
  }
  
  // Replace console.warn with logger.warn
  if (content.includes('console.warn')) {
    content = content.replace(/console\.warn\(/g, 'logger.warn(');
    modified = true;
  }
  
  // Replace console.info with logger.info
  if (content.includes('console.info')) {
    content = content.replace(/console\.info\(/g, 'logger.info(');
    modified = true;
  }
  
  // Replace console.debug with logger.debug
  if (content.includes('console.debug')) {
    content = content.replace(/console\.debug\(/g, 'logger.debug(');
    modified = true;
  }
  
  if (modified) {
    fs.writeFileSync(file, content, 'utf8');
    console.log(`Updated: ${path.relative(srcDir, file)}`);
  }
});

console.log('Done!');

