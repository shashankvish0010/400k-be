// Simple test script to verify AI service integration
const { aiService } = require('./dist/services/aiService');

async function testAIService() {
  console.log('🧪 Testing AI Service Integration...\n');

  try {
    // Test 1: Language Detection
    console.log('1. Testing Language Detection...');
    const detectionResult = await aiService.detectLanguage('Hello, how are you today?');
    console.log('✅ Language Detection Result:', detectionResult);
    console.log('');

    // Test 2: Text Translation
    console.log('2. Testing Text Translation...');
    const translationResult = await aiService.translateText('Hello, how are you?', {
      sourceLanguage: 'en',
      targetLanguage: 'es',
      preserveFormatting: true
    });
    console.log('✅ Translation Result:', translationResult);
    console.log('');

    // Test 3: Chat functionality
    console.log('3. Testing Chat Functionality...');
    const chatResult = await aiService.chat([
      { role: 'user', content: 'What is the capital of France?' }
    ]);
    console.log('✅ Chat Result:', chatResult.text);
    console.log('');

    console.log('🎉 All AI service tests completed successfully!');
  } catch (error) {
    console.error('❌ AI service test failed:', error.message);
    console.log('\nNote: Make sure you have set up your AI provider API keys in the environment variables.');
    console.log('Required environment variables:');
    console.log('- OPENAI_API_KEY (for OpenAI)');
    console.log('- ANTHROPIC_API_KEY (for Anthropic)');
    console.log('- AI_PROVIDER (openai or anthropic)');
  }
}

// Run the test
testAIService();

