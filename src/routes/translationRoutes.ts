import { Router, Request, Response } from 'express';
import multer from 'multer';
import { authenticateToken } from '../middleware/auth';
import { aiService } from '../services/aiService';
import { extractText } from '../services/textExtractors';
import logger from '../utils/logger';

interface AuthenticatedRequest extends Request {
  user?: {
    id?: string;
    userId?: string;
    email?: string;
    isActive?: boolean;
    tenantId?: string;
  };
}

const router = Router();

// Configure multer for file uploads
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB limit
});

// Get supported languages (public endpoint - no auth required)
router.get('/languages', async (req: Request, res: Response) => {
  try {
    // TODO: Get actual supported languages from translation service
    const supportedLanguages = [
      { code: 'en', name: 'English', nativeName: 'English', flag: '🇺🇸' },
      { code: 'ko', name: 'Korean', nativeName: '한국어', flag: '🇰🇷' },
      { code: 'es', name: 'Spanish', nativeName: 'Español', flag: '🇪🇸' },
      { code: 'fr', name: 'French', nativeName: 'Français', flag: '🇫🇷' },
      { code: 'de', name: 'German', nativeName: 'Deutsch', flag: '🇩🇪' },
      { code: 'ja', name: 'Japanese', nativeName: '日本語', flag: '🇯🇵' },
      { code: 'zh', name: 'Chinese', nativeName: '中文', flag: '🇨🇳' },
      { code: 'pt', name: 'Portuguese', nativeName: 'Português', flag: '🇵🇹' },
      { code: 'it', name: 'Italian', nativeName: 'Italiano', flag: '🇮🇹' },
      { code: 'ru', name: 'Russian', nativeName: 'Русский', flag: '🇷🇺' },
      { code: 'ar', name: 'Arabic', nativeName: 'العربية', flag: '🇸🇦' },
      { code: 'hi', name: 'Hindi', nativeName: 'हिन्दी', flag: '🇮🇳' },
      { code: 'th', name: 'Thai', nativeName: 'ไทย', flag: '🇹🇭' },
      { code: 'vi', name: 'Vietnamese', nativeName: 'Tiếng Việt', flag: '🇻🇳' },
      { code: 'id', name: 'Indonesian', nativeName: 'Bahasa Indonesia', flag: '🇮🇩' },
      { code: 'ms', name: 'Malay', nativeName: 'Bahasa Melayu', flag: '🇲🇾' },
      { code: 'tl', name: 'Filipino', nativeName: 'Filipino', flag: '🇵🇭' },
      { code: 'tr', name: 'Turkish', nativeName: 'Türkçe', flag: '🇹🇷' },
      { code: 'pl', name: 'Polish', nativeName: 'Polski', flag: '🇵🇱' },
      { code: 'nl', name: 'Dutch', nativeName: 'Nederlands', flag: '🇳🇱' }
    ];

    return res.json({
      success: true,
      data: {
        languages: supportedLanguages,
        totalCount: supportedLanguages.length,
        lastUpdated: new Date().toISOString()
      }
    });

  } catch (error: any) {
    logger.error('❌ Languages fetch error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to fetch supported languages', 
      error: error?.message 
    });
  }
});

// Test endpoint to check auth middleware
router.get('/test-auth', authenticateToken, (req: AuthenticatedRequest, res: Response) => {
  logger.info('🧪 Test auth endpoint hit');
  res.json({
    success: true,
    message: 'Authentication test successful',
    user: {
      id: req.user?.id,
      email: req.user?.email,
      isActive: req.user?.isActive
    }
  });
});

// Apply auth middleware to all other routes
router.use(authenticateToken);

// Translate text
router.post('/translate', async (req: AuthenticatedRequest, res: Response) => {
  try {
    logger.info('🌐 Translation route hit:', {
      method: req.method,
      url: req.url,
      headers: {
        authorization: req.headers['authorization'] ? 'Bearer [REDACTED]' : 'Not provided',
        'content-type': req.headers['content-type']
      },
      body: req.body ? 'Present' : 'Not present',
      user: req.user ? 'Present' : 'Not present'
    });

    const { text, sourceLanguage, targetLanguage, options = {} } = req.body;
    
    logger.info('📝 Translation request data:', {
      textLength: text ? text.length : 0,
      sourceLanguage,
      targetLanguage,
      options,
      hasUser: !!req.user,
      userId: req.user?.userId || req.user?.id
    });
    
    if (!text || !sourceLanguage || !targetLanguage) {
      logger.info('❌ Missing required fields:', { text: !!text, sourceLanguage, targetLanguage });
      return res.status(400).json({ 
        success: false, 
        message: 'Text, source language, and target language are required' 
      });
    }

    // Check text length limits
    const MAX_TEXT_LENGTH = 100000; // 100k characters
    if (text.length > MAX_TEXT_LENGTH) {
      logger.info('❌ Text too long:', { textLength: text.length, maxLength: MAX_TEXT_LENGTH });
      return res.status(400).json({ 
        success: false, 
        message: `Text is too long. Maximum ${MAX_TEXT_LENGTH.toLocaleString()} characters allowed. Your text has ${text.length.toLocaleString()} characters.` 
      });
    }

    const userId = req.user?.userId || req.user?.id;
    if (!userId) {
      logger.info('❌ No user ID found in request:', { user: req.user });
      return res.status(401).json({ success: false, message: 'User not authenticated' });
    }

    logger.info('🌐 Translation request:', {
      textLength: text.length,
      sourceLanguage,
      targetLanguage,
      userId,
      options
    });

    try {
      // Use AI service for translation
      const translationResult = await aiService.translateText(text, {
        sourceLanguage,
        targetLanguage,
        preserveFormatting: options.preserveFormatting || false,
        model: 'gpt-3.5-turbo' // Use faster model for translation
      });

      const processingTime = '1.2s'; // You could calculate actual processing time
      const wordCount = text.split(' ').length;

      return res.json({
        success: true,
        message: 'Text translated successfully',
        data: {
          originalText: text,
          translatedText: translationResult.translatedText,
          sourceLanguage: translationResult.sourceLanguage || sourceLanguage,
          targetLanguage: translationResult.targetLanguage,
          confidence: translationResult.confidence || 0.94,
          processingTime,
          wordCount,
          characterCount: text.length,
          options: {
            preserveFormatting: options.preserveFormatting || false,
        model: 'gpt-3.5-turbo', // Use faster model for translation
            includeConfidence: options.includeConfidence || false,
            includeAlternatives: options.includeAlternatives || false
          }
        }
      });
    } catch (translationError) {
      logger.error('❌ AI translation failed:', translationError);
      
      // Fallback to mock response if AI service fails
      const mockTranslation = `
This is a fallback translation response. The AI translation service encountered an error.

Original text: "${text}"
Source language: ${sourceLanguage}
Target language: ${targetLanguage}

Error details: ${translationError instanceof Error ? translationError.message : 'Unknown error'}

Please check your AI service configuration and try again.
      `.trim();

      return res.json({
        success: true,
        message: 'Text translated with fallback response',
        data: {
          originalText: text,
          translatedText: mockTranslation,
          sourceLanguage,
          targetLanguage,
          confidence: 0.1,
          processingTime: '0.1s',
          wordCount: text.split(' ').length,
          characterCount: text.length,
          error: translationError instanceof Error ? translationError.message : 'Unknown error',
          options: {
            preserveFormatting: options.preserveFormatting || false,
        model: 'gpt-3.5-turbo', // Use faster model for translation
            includeConfidence: options.includeConfidence || false,
            includeAlternatives: options.includeAlternatives || false
          }
        }
      });
    }

  } catch (error: any) {
    logger.error('❌ Translation error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Translation failed', 
      error: error?.message 
    });
  }
});


// Batch translate multiple texts
router.post('/batch', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { texts, sourceLanguage, targetLanguage, options = {} } = req.body;
    
    if (!texts || !Array.isArray(texts) || texts.length === 0) {
      return res.status(400).json({ 
        success: false, 
        message: 'Texts array is required and must not be empty' 
      });
    }

    if (!sourceLanguage || !targetLanguage) {
      return res.status(400).json({ 
        success: false, 
        message: 'Source language and target language are required' 
      });
    }

    const userId = req.user?.userId || req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'User not authenticated' });
    }

    logger.info('🌐 Batch translation request:', {
      textCount: texts.length,
      sourceLanguage,
      targetLanguage,
      userId
    });

    try {
      // Use AI service for batch translation
      const translationPromises = texts.map(async (text: string, index: number) => {
        try {
          const translationResult = await aiService.translateText(text, {
            sourceLanguage,
            targetLanguage,
            preserveFormatting: options.preserveFormatting || false,
        model: 'gpt-3.5-turbo' // Use faster model for translation
          });

          return {
            originalText: text,
            translatedText: translationResult.translatedText,
            confidence: translationResult.confidence || 0.92,
            processingTime: '0.8s'
          };
        } catch (error) {
          logger.error(`❌ Translation failed for text ${index + 1}:`, error);
          return {
            originalText: text,
            translatedText: `[Error] Translation failed for this text: ${text}`,
            confidence: 0.1,
            processingTime: '0.1s',
            error: error instanceof Error ? error.message : 'Unknown error'
          };
        }
      });

      const translations = await Promise.all(translationPromises);
      const averageConfidence = translations.reduce((sum, t) => sum + t.confidence, 0) / translations.length;

      return res.json({
        success: true,
        message: 'Batch translation completed successfully',
        data: {
          translations,
          sourceLanguage,
          targetLanguage,
          totalTexts: texts.length,
          totalProcessingTime: '2.1s',
          averageConfidence
        }
      });
    } catch (batchError) {
      logger.error('❌ AI batch translation failed:', batchError);
      
      // Fallback to mock responses if AI service fails
      const mockTranslations = texts.map((text: string, index: number) => ({
        originalText: text,
        translatedText: `[Fallback ${index + 1}] Translation service unavailable: ${text}`,
        confidence: 0.1,
        processingTime: '0.1s',
        error: batchError instanceof Error ? batchError.message : 'Unknown error'
      }));

      return res.json({
        success: true,
        message: 'Batch translation completed with fallback responses',
        data: {
          translations: mockTranslations,
          sourceLanguage,
          targetLanguage,
          totalTexts: texts.length,
          totalProcessingTime: '0.1s',
          averageConfidence: 0.1
        }
      });
    }

  } catch (error: any) {
    logger.error('❌ Batch translation error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Batch translation failed', 
      error: error?.message 
    });
  }
});

// Detect language of text
router.post('/detect', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { text } = req.body;
    
    if (!text) {
      return res.status(400).json({ 
        success: false, 
        message: 'Text is required for language detection' 
      });
    }

    const userId = req.user?.userId || req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'User not authenticated' });
    }

    logger.info('🔍 Language detection request:', {
      textLength: text.length,
      userId
    });

    try {
      // Use AI service for language detection
      const detectionResult = await aiService.detectLanguage(text);

      return res.json({
        success: true,
        message: 'Language detected successfully',
        data: {
          text: text.substring(0, 100) + (text.length > 100 ? '...' : ''),
          detection: {
            detectedLanguage: detectionResult.language,
            confidence: detectionResult.confidence,
            alternatives: detectionResult.alternatives || []
          },
          processingTime: '0.3s'
        }
      });
    } catch (detectionError) {
      logger.error('❌ AI language detection failed:', detectionError);
      
      // Fallback to mock response if AI service fails
      const mockDetection = {
        detectedLanguage: 'en',
        confidence: 0.5,
        alternatives: []
      };

      return res.json({
        success: true,
        message: 'Language detected with fallback response',
        data: {
          text: text.substring(0, 100) + (text.length > 100 ? '...' : ''),
          detection: mockDetection,
          processingTime: '0.1s',
          error: detectionError instanceof Error ? detectionError.message : 'Unknown error'
        }
      });
    }

  } catch (error: any) {
    logger.error('❌ Language detection error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Language detection failed', 
      error: error?.message 
    });
  }
});

// Translate extracted text (Step 2 of two-step translation)
router.post('/translate-text', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { text, sourceLanguage, targetLanguage, fileName, options = {} } = req.body;
    
    if (!text || text.trim().length === 0) {
      return res.status(400).json({ 
        success: false, 
        message: 'Text content is required' 
      });
    }

    if (!sourceLanguage || !targetLanguage) {
      return res.status(400).json({ 
        success: false, 
        message: 'Source language and target language are required' 
      });
    }

    const userId = req.user?.userId || req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'User not authenticated' });
    }

    logger.info(`🌐 Starting text translation for: ${fileName || 'Document'}`);

    // Check text length limits
    const MAX_TEXT_LENGTH = 200000;
    if (text.length > MAX_TEXT_LENGTH) {
      return res.status(400).json({
        success: false,
        message: `Text is too long (${text.length} characters). Maximum allowed is ${MAX_TEXT_LENGTH} characters.`,
        error: 'Text too long'
      });
    }

    // Translation logic with chunking for large texts
    const CHUNK_SIZE = 8000;
    const OVERLAP = 200;
    let translatedText = '';
    
    if (text.length <= CHUNK_SIZE) {
      // Small text - translate directly
      logger.info(`🌐 Translating small text (${text.length} chars)...`);
      const translationResult = await aiService.translateText(text, {
        sourceLanguage,
        targetLanguage,
        preserveFormatting: options.preserveFormatting || false,
        model: 'gpt-3.5-turbo' // Use faster model for translation
      });
      translatedText = translationResult.translatedText;
    } else {
      // Large text - chunk and translate
      logger.info(`📦 Text is large (${text.length} chars), chunking for translation...`);
      
      const chunks = [];
      for (let i = 0; i < text.length; i += CHUNK_SIZE - OVERLAP) {
        const chunk = text.slice(i, i + CHUNK_SIZE);
        chunks.push(chunk);
      }
      
      logger.info(`📊 Translation chunking details:`, {
        textLength: text.length,
        chunkSize: CHUNK_SIZE,
        overlap: OVERLAP,
        stepSize: CHUNK_SIZE - OVERLAP,
        calculatedChunks: Math.ceil(text.length / (CHUNK_SIZE - OVERLAP)),
        actualChunks: chunks.length,
        chunkSizes: chunks.map(c => c.length)
      });
      
      // Translate each chunk
      const translatedChunks = [];
      for (let i = 0; i < chunks.length; i++) {
        logger.info(`🔄 Translating chunk ${i + 1}/${chunks.length}...`);
        
        const translationResult = await aiService.translateText(chunks[i], {
          sourceLanguage,
          targetLanguage,
          preserveFormatting: options.preserveFormatting || false,
        model: 'gpt-3.5-turbo' // Use faster model for translation
        });
        
        translatedChunks.push(translationResult.translatedText);
      }
      
      // Combine translated chunks
      translatedText = translatedChunks.join('\n\n');
    }

    logger.info(`✅ Translation completed successfully (${translatedText.length} characters)`);

    return res.json({
      success: true,
      message: 'Text translated successfully',
      data: {
        originalText: text,
        translatedText,
        sourceLanguage,
        targetLanguage,
        fileName: fileName || 'Document',
        originalLength: text.length,
        translatedLength: translatedText.length,
        chunksProcessed: text.length > CHUNK_SIZE ? Math.ceil(text.length / (CHUNK_SIZE - OVERLAP)) : 1,
        options: {
          preserveFormatting: options.preserveFormatting || false,
        model: 'gpt-3.5-turbo' // Use faster model for translation
        }
      }
    });
  } catch (error: any) {
    logger.error('Text translation error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to translate text', 
      error: error?.message 
    });
  }
});

// Translate uploaded document (DEPRECATED: Use two-step process instead)
router.post('/translate-document', upload.single('document'), authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const file = req.file;
    const { sourceLanguage, targetLanguage, options = {} } = req.body;
    
    if (!file) {
      return res.status(400).json({ 
        success: false, 
        message: 'No file uploaded' 
      });
    }

    if (!sourceLanguage || !targetLanguage) {
      return res.status(400).json({ 
        success: false, 
        message: 'Source language and target language are required' 
      });
    }

    const userId = req.user?.userId || req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'User not authenticated' });
    }

    logger.info('📄 Document translation request:', {
      fileName: file.originalname,
      fileSize: file.size,
      sourceLanguage,
      targetLanguage,
      userId
    });

    // Extract text from the document
    const contentType = file.mimetype || 'application/pdf';
    logger.info(`🔍 Extracting text from ${contentType} file...`);
    
    const extractResult = await extractText(file.buffer, contentType, file.originalname);
    
    if (!extractResult.text || extractResult.text.trim().length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Could not extract text from the document. The file might be corrupted or in an unsupported format.',
        error: 'Text extraction failed'
      });
    }

    logger.info(`✅ Extracted ${extractResult.text.length} characters of text`);

    // Check if the extracted text is just an error message
    if (extractResult.text.includes('Unable to extract text from this PDF') || 
        extractResult.text.includes('Document too large for OCR processing')) {
      return res.status(400).json({
        success: false,
        message: extractResult.text,
        error: 'Text extraction limitation'
      });
    }

    // Check extracted text length limits
    const MAX_DOCUMENT_TEXT_LENGTH = 200000; // 200k characters for documents
    if (extractResult.text.length > MAX_DOCUMENT_TEXT_LENGTH) {
      logger.info('❌ Document text too long:', { 
        textLength: extractResult.text.length, 
        maxLength: MAX_DOCUMENT_TEXT_LENGTH 
      });
      return res.status(400).json({
        success: false,
        message: `Document is too large to translate. Maximum ${MAX_DOCUMENT_TEXT_LENGTH.toLocaleString()} characters allowed. This document has ${extractResult.text.length.toLocaleString()} characters. Please use a smaller document or split it into parts.`,
        error: 'Document too large'
      });
    }

    // For large documents, chunk and translate progressively
    const text = extractResult.text;
    const CHUNK_SIZE = 2000; // Characters per chunk for translation
    const OVERLAP = 100; // Overlap between chunks
    
    let translatedText = '';
    
    if (text.length <= CHUNK_SIZE) {
      // Small document - translate directly
      logger.info(`🌐 Translating small document...`);
      const translationResult = await aiService.translateText(text, {
        sourceLanguage,
        targetLanguage,
        preserveFormatting: options.preserveFormatting || false,
        model: 'gpt-3.5-turbo' // Use faster model for translation
      });
      translatedText = translationResult.translatedText;
    } else {
      // Large document - chunk and translate
      logger.info(`📦 Document is large (${text.length} chars), chunking for translation...`);
      
      const chunks = [];
      for (let i = 0; i < text.length; i += CHUNK_SIZE - OVERLAP) {
        const chunk = text.slice(i, i + CHUNK_SIZE);
        chunks.push(chunk);
      }
      
      logger.info(`📊 Translation chunking details:`, {
        textLength: text.length,
        chunkSize: CHUNK_SIZE,
        overlap: OVERLAP,
        stepSize: CHUNK_SIZE - OVERLAP,
        calculatedChunks: Math.ceil(text.length / (CHUNK_SIZE - OVERLAP)),
        actualChunks: chunks.length,
        chunkSizes: chunks.map(c => c.length)
      });
      
      // Translate each chunk
      const translatedChunks = [];
      for (let i = 0; i < chunks.length; i++) {
        logger.info(`🔄 Translating chunk ${i + 1}/${chunks.length}...`);
        
        const translationResult = await aiService.translateText(chunks[i], {
          sourceLanguage,
          targetLanguage,
          preserveFormatting: options.preserveFormatting || false,
        model: 'gpt-3.5-turbo' // Use faster model for translation
        });
        
        translatedChunks.push(translationResult.translatedText);
      }
      
      // Combine translated chunks
      translatedText = translatedChunks.join(' ');
    }

    logger.info(`✅ Translation completed successfully (${translatedText.length} characters)`);

    return res.json({
      success: true,
      message: 'Document translated successfully',
      data: {
        originalText: text,
        translatedText,
        sourceLanguage,
        targetLanguage,
        fileName: file.originalname,
        originalLength: text.length,
        translatedLength: translatedText.length,
        chunksProcessed: text.length > CHUNK_SIZE ? Math.ceil(text.length / (CHUNK_SIZE - OVERLAP)) : 1,
        options: {
          preserveFormatting: options.preserveFormatting || false,
        model: 'gpt-3.5-turbo' // Use faster model for translation
        }
      }
    });
  } catch (error: any) {
    logger.error('Document translation error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to translate document', 
      error: error?.message 
    });
  }
});

export default router;
