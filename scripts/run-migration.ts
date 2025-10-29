#!/usr/bin/env ts-node

/**
 * Script to run the folder path migration
 * Usage: npm run migrate-folder-paths
 * or: npx ts-node scripts/run-migration.ts
 */

import { migrateFolderPaths } from './migrate-folder-paths';

async function main() {
  console.log('🚀 Starting folder path migration...');
  
  try {
    await migrateFolderPaths();
    console.log('✅ Migration completed successfully!');
    process.exit(0);
  } catch (error) {
    console.error('❌ Migration failed:', error);
    process.exit(1);
  }
}

// Run if this file is executed directly
if (require.main === module) {
  main();
}
