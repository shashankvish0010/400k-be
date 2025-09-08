# LawFirm AI Backend Server

A TypeScript-based backend server built with Express.js, TypeORM, and PostgreSQL, following the exact same architecture as Outspark backend.

## 🏗️ Architecture

This backend follows the exact same folder structure and patterns as the Outspark AI backend:

```
src/
├── Controllers/          # Business logic controllers
├── Database/             # Database configuration and models
│   ├── config/          # Database connection
│   └── models/          # TypeORM entities
├── middleware/           # Express middleware
├── routes/               # API route definitions
├── services/             # Business logic services
├── types/                # TypeScript type definitions
├── utils/                # Utility functions
├── scripts/              # Database scripts
├── prompts/              # AI prompt templates
└── index.ts              # Main application entry
```

## 🚀 Features

- **TypeScript**: Full type safety and modern ES2020 features
- **TypeORM**: Object-Relational Mapping with PostgreSQL
- **JWT Authentication**: Secure token-based authentication
- **Beautiful Logging**: Emoji-based console output with colors
- **Route Versioning**: `/api/v1` structure for API organization
- **Middleware Pattern**: Clean separation of concerns
- **Service Layer**: Business logic organization

## 🛠️ Technology Stack

- **Runtime**: Node.js 18+
- **Framework**: Express.js
- **Database**: PostgreSQL with TypeORM
- **Authentication**: JWT with bcryptjs
- **Validation**: Built-in validation
- **Security**: Helmet.js, CORS
- **Development**: ts-node-dev for hot reloading

## 📦 Installation

1. **Install Dependencies:**
   ```bash
   npm install
   ```

2. **Environment Setup:**
   ```bash
   cp .env.example .env
   # Edit .env with your database credentials
   ```

3. **Database Setup:**
   ```sql
   CREATE DATABASE lawfirm_db;
   ```

## 🚀 Development

```bash
# Start development server with hot reload
npm run dev

# Build for production
npm run build

# Start production server
npm start

# Clean build directory
npm run clean
```

## 🔧 Environment Variables

Required environment variables:

- `DB_HOST`, `DB_PORT`, `DB_USERNAME`, `DB_PASSWORD`, `DB_NAME`
- `JWT_SECRET`
- `NODE_ENV`
- `PORT`

## 📡 API Endpoints

- **Base URL**: `/api/v1`
- **Authentication**: `/api/v1/auth/*`
- **Users**: `/api/v1/users/*`
- **Documents**: `/api/v1/documents/*`
- **AI Chat**: `/api/v1/ai-chat/*`
- **Upload**: `/api/v1/upload/*`
- **Dashboard**: `/api/v1/dashboard/*`

## 🎨 Beautiful Console Output

The server features beautiful emoji-based logging:

```
🚀 ======================================
   LawFirm AI Backend Server Started
🚀 ======================================
📍 Environment: development
🔗 Server URL: http://localhost:5000
💚 Health check: http://localhost:5000/health
🔧 API Base: http://localhost:5000/api/v1
🚀 ======================================
✅ Database connection established successfully
⏰ Initializing cron jobs...
🎯 Starting personalization processing...
📋 Starting upload job processing...
```

## 🔒 Security Features

- JWT token authentication
- Password hashing with bcryptjs
- Helmet.js security headers
- CORS protection
- Input validation
- SQL injection protection via TypeORM

## 📱 API Response Format

All API responses follow a consistent format:

```json
{
  "success": true,
  "message": "Operation completed successfully",
  "data": { ... },
  "error": null
}
```

## 🚀 Next Steps

1. Implement document upload service
2. Add AI chat functionality
3. Create user management features
4. Add dashboard analytics
5. Implement cron jobs
6. Add AWS S3 integration
7. Implement AI services (OpenAI, Anthropic)

## 🤝 Contributing

Follow the same patterns and structure as the existing codebase. All new features should:

- Use TypeScript with proper types
- Follow the controller-service pattern
- Include proper error handling
- Use the beautiful logging system
- Follow the established route structure

## 📄 License

ISC License 