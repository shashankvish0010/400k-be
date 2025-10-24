// utils/qpdf.ts - Low-memory PDF splitting utility
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/**
 * Create an empty PDF file as fallback for corrupted chunks
 */
async function createEmptyPdf(outputPath: string): Promise<void> {
  try {
    // Create a minimal PDF with one empty page
    const emptyPdfContent = `%PDF-1.4
1 0 obj
<<
/Type /Catalog
/Pages 2 0 R
>>
endobj

2 0 obj
<<
/Type /Pages
/Kids [3 0 R]
/Count 1
>>
endobj

3 0 obj
<<
/Type /Page
/Parent 2 0 R
/MediaBox [0 0 612 792]
/Contents 4 0 R
/Resources <<
  /Font <<
    /F1 5 0 R
  >>
>>
>>
endobj

4 0 obj
<<
/Length 44
>>
stream
BT
/F1 12 Tf
72 720 Td
(Empty page due to PDF corruption) Tj
ET
endstream
endobj

5 0 obj
<<
/Type /Font
/Subtype /Type1
/BaseFont /Helvetica
>>
endobj

xref
0 6
0000000000 65535 f 
0000000009 00000 n 
0000000058 00000 n 
0000000115 00000 n 
0000000274 00000 n 
0000000368 00000 n 
trailer
<<
/Size 6
/Root 1 0 R
>>
startxref
465
%%EOF`;

    await fs.writeFile(outputPath, emptyPdfContent);
    console.log(`📄 Created empty PDF fallback: ${outputPath}`);
  } catch (error) {
    console.error('❌ Failed to create empty PDF fallback:', error);
    throw error;
  }
}

/**
 * Check if qpdf is available
 */
async function resolveQPDF(): Promise<{ cmd: string; base: string[] }> {
  try {
    await run('qpdf', ['--version']);
    return { cmd: 'qpdf', base: [] };
  } catch {
    throw new Error('qpdf not found on PATH. Please install qpdf.');
  }
}

/**
 * Get total page count of a PDF file
 */
export async function getPdfPageCount(pdfPath: string): Promise<number> {
  try {
    const { cmd, base } = await resolveQPDF();
    const { stdout } = await run(cmd, [...base, '--show-npages', pdfPath]);
    const pageCount = parseInt(stdout.trim(), 10);
    // console.log(`📄 PDF has ${pageCount} pages`);
    return pageCount;
  } catch (error) {
    console.error('❌ Failed to get PDF page count:', error);
    throw new Error(`Failed to get PDF page count: ${error}`);
  }
}

/**
 * Split a large PDF into smaller chunks using qpdf
 * This uses qpdf's --pages option which is very memory-efficient
 * 
 * @param inputPath - Path to input PDF file
 * @param outputDir - Directory to save split PDFs
 * @param pagesPerChunk - Number of pages per chunk (default: 50)
 * @returns Array of output file paths
 */
export async function splitPdfIntoChunks(
  inputPath: string,
  outputDir: string,
  pagesPerChunk: number = 50
): Promise<string[]> {
  // console.log(`📄 Splitting PDF into chunks of ${pagesPerChunk} pages...`);
  
  try {
    const { cmd, base } = await resolveQPDF();
    
    // Get total page count
    const totalPages = await getPdfPageCount(inputPath);
    
    if (totalPages === 0) {
      throw new Error('PDF has no pages');
    }
    
    // Calculate number of chunks
    const numChunks = Math.ceil(totalPages / pagesPerChunk);
    console.log(`📊 ${totalPages} pages → ${numChunks} chunks`);
    
    const outputPaths: string[] = [];
    
    // Split into chunks
    for (let chunkIndex = 0; chunkIndex < numChunks; chunkIndex++) {
      const startPage = chunkIndex * pagesPerChunk + 1;
      const endPage = Math.min((chunkIndex + 1) * pagesPerChunk, totalPages);
      
      const outputPath = path.join(outputDir, `chunk_${chunkIndex + 1}_pages_${startPage}-${endPage}.pdf`);
      
      // console.log(`✂️ Creating chunk ${chunkIndex + 1}/${numChunks}: pages ${startPage}-${endPage}`);
      
      // Use qpdf to extract pages (very low memory usage)
      // qpdf input.pdf output.pdf --pages input.pdf startPage-endPage --
      try {
        await run(cmd, [
          ...base,
          inputPath,
          outputPath,
          '--pages',
          inputPath,
          `${startPage}-${endPage}`,
          '--'
        ], {
          maxBuffer: 10 * 1024 * 1024 // 10MB buffer (small since qpdf is memory-efficient)
        });
      } catch (qpdfError: any) {
        // If qpdf fails due to corrupted streams, try with --warning-exit-0 flag
        console.warn(`⚠️ qpdf failed for chunk ${chunkIndex + 1}, trying with --warning-exit-0:`, qpdfError.message);
        
        try {
          await run(cmd, [
            ...base,
            '--warning-exit-0',
            inputPath,
            outputPath,
            '--pages',
            inputPath,
            `${startPage}-${endPage}`,
            '--'
          ], {
            maxBuffer: 10 * 1024 * 1024
          });
          console.log(`✅ Chunk ${chunkIndex + 1} created with warnings`);
        } catch (warningError: any) {
          // If even --warning-exit-0 fails, create an empty PDF as fallback
          console.warn(`⚠️ qpdf with --warning-exit-0 also failed for chunk ${chunkIndex + 1}, creating empty chunk:`, warningError.message);
          
          // Create an empty PDF as fallback
          await createEmptyPdf(outputPath);
        }
      }
      
      // console.log(`✅ Chunk ${chunkIndex + 1} created: ${outputPath}`);
      outputPaths.push(outputPath);
      
      // Check memory usage
      const memUsage = process.memoryUsage();
      const rssMB = Math.round(memUsage.rss / 1024 / 1024);
      // console.log(`💾 Memory usage: ${rssMB}MB`);
      
      // If memory is getting high, force garbage collection
      if (rssMB > 300 && global.gc) {
        // console.log('🧹 Running garbage collection...');
        global.gc();
      }
    }
    
    console.log(`✅ PDF split into ${outputPaths.length} chunks`);
    return outputPaths;
    
  } catch (error) {
    console.error('❌ Failed to split PDF:', error);
    throw new Error(`Failed to split PDF: ${error}`);
  }
}

/**
 * Split a PDF buffer into chunks
 * This saves the buffer to a temp file first, then uses splitPdfIntoChunks
 */
export async function splitPdfBufferIntoChunks(
  buffer: Buffer,
  pagesPerChunk: number = 50
): Promise<{ chunks: string[]; workdir: string }> {
  const workdir = await fs.mkdtemp(path.join(os.tmpdir(), 'pdf-split-'));
  const inputPath = path.join(workdir, 'input.pdf');
  
  try {
    // Write buffer to temp file
    // console.log(`💾 Writing ${buffer.length} bytes to temp file...`);
    await fs.writeFile(inputPath, buffer);
    
    // Split the PDF
    const chunks = await splitPdfIntoChunks(inputPath, workdir, pagesPerChunk);
    
    return { chunks, workdir };
  } catch (error) {
    // Cleanup on error
    try {
      await fs.rm(workdir, { recursive: true, force: true });
    } catch (cleanupError) {
      console.warn('⚠️ Could not cleanup temp directory:', cleanupError);
    }
    throw error;
  }
}

/**
 * Merge multiple PDFs into one using qpdf
 * Useful for reassembling processed chunks
 */
export async function mergePdfs(
  inputPaths: string[],
  outputPath: string
): Promise<void> {
  // console.log(`🔗 Merging ${inputPaths.length} PDFs...`);
  
  try {
    const { cmd, base } = await resolveQPDF();
    
    // Build qpdf merge command
    // qpdf --empty output.pdf --pages input1.pdf input2.pdf ... --
    const args = [
      ...base,
      '--empty',
      outputPath,
      '--pages',
      ...inputPaths,
      '--'
    ];
    
    await run(cmd, args, {
      maxBuffer: 20 * 1024 * 1024 // 20MB buffer
    });
    
    // console.log(`✅ PDFs merged successfully: ${outputPath}`);
  } catch (error) {
    console.error('❌ Failed to merge PDFs:', error);
    throw new Error(`Failed to merge PDFs: ${error}`);
  }
}

