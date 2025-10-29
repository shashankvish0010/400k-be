const jwt = require('jsonwebtoken');

// Generate a test JWT token for development
const testUserId = 'test-user-123';
const jwtSecret = process.env.JWT_SECRET || 'your-secret-key';

const token = jwt.sign(
  { 
    userId: testUserId,
    email: 'test@example.com',
    role: 'admin'
  },
  jwtSecret,
  { expiresIn: '24h' }
);

console.log('🔑 Test JWT Token Generated:');
console.log('================================');
console.log(token);
console.log('================================');
console.log('');
console.log('📋 To use this token:');
console.log('1. Open browser developer tools');
console.log('2. Go to Application/Storage tab');
console.log('3. Set localStorage key "token" to the token above');
console.log('4. Set localStorage key "user" to: {"id":"test-user-123","email":"test@example.com","role":"admin"}');
console.log('');
console.log('⚠️  Note: This is for development only. Do not use in production!');
