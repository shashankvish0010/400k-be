import { AppDataSource } from '../Database/config/database';
import { UploadItem } from '../Database/models/UploadItem';
import { IsNull } from 'typeorm';

/**
 * Migration script to populate folderPath, fileName, and parentPath fields
 * from existing objectKey values in the UploadItem table.
 */
export async function migrateFolderPaths() {
  console.log('🔄 Starting folder path migration...');
  
  try {
    await AppDataSource.initialize();
    const uploadItemRepo = AppDataSource.getRepository(UploadItem);
    
    // Get all upload items that don't have folderPath populated yet
    const items = await uploadItemRepo.find({
      where: { folderPath: IsNull() }
    });
    
    console.log(`📊 Found ${items.length} items to migrate`);
    
    let migratedCount = 0;
    let skippedCount = 0;
    
    for (const item of items) {
      try {
        const objectKey = item.objectKey;
        
        // Skip if objectKey is null or empty
        if (!objectKey) {
          skippedCount++;
          continue;
        }
        
        // Extract folder path and file name from objectKey
        // Format: uploads/2024-01-15/uuid-filename.pdf
        // or: large-files/uuid-filename.pdf
        const pathParts = objectKey.split('/');
        
        if (pathParts.length < 2) {
          // No folder structure, treat as root
          item.folderPath = '';
          item.fileName = pathParts[0] || item.originalFileName;
          item.parentPath = null;
        } else {
          // Extract folder path (everything except the last part)
          const folderParts = pathParts.slice(0, -1);
          item.folderPath = folderParts.join('/') + '/';
          
          // Extract file name (last part)
          item.fileName = pathParts[pathParts.length - 1] || item.originalFileName;
          
          // Extract parent path (everything except the last folder)
          if (folderParts.length > 1) {
            const parentParts = folderParts.slice(0, -1);
            item.parentPath = parentParts.join('/') + '/';
          } else {
            item.parentPath = null;
          }
        }
        
        // Update the item
        await uploadItemRepo.save(item);
        migratedCount++;
        
        if (migratedCount % 100 === 0) {
          console.log(`✅ Migrated ${migratedCount}/${items.length} items`);
        }
        
      } catch (error) {
        console.error(`❌ Error migrating item ${item.id}:`, error);
        skippedCount++;
      }
    }
    
    console.log(`🎉 Migration completed!`);
    console.log(`✅ Migrated: ${migratedCount} items`);
    console.log(`⏭️ Skipped: ${skippedCount} items`);
    
  } catch (error) {
    console.error('❌ Migration failed:', error);
    throw error;
  } finally {
    await AppDataSource.destroy();
  }
}

// Run migration if this file is executed directly
if (require.main === module) {
  migrateFolderPaths()
    .then(() => {
      console.log('✅ Migration script completed successfully');
      process.exit(0);
    })
    .catch((error) => {
      console.error('❌ Migration script failed:', error);
      process.exit(1);
    });
}
