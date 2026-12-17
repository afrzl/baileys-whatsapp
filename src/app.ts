import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { config } from 'dotenv';
import { sessionRoutes, messageRoutes, legacyRoutes } from '@/routes/index.js';
import {
  errorHandler,
  notFoundHandler,
  requestLogger
} from '@/middleware/index.js';
import { DatabaseService, WhatsAppService } from '@/services/index.js';

// Load environment variables
config();

if (!process.env.API_KEYS || process.env.API_KEYS.trim().length === 0) {
  console.error('FATAL: API_KEYS environment variable is required.');
  process.exit(1);
}

const app = express();
app.set('trust proxy', 1);

// Security & core middleware
app.use(helmet());

const corsOrigin = process.env.CORS_ORIGIN || '*';
app.use(
  cors({
    origin: corsOrigin === '*' ? '*' : corsOrigin.split(',').map((o) => o.trim()),
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Origin', 'X-Requested-With', 'Content-Type', 'Accept', 'Authorization', 'x-api-key']
  })
);

const rateLimitWindowMs = Math.max(1000, parseInt(process.env.RATE_LIMIT_WINDOW_MS || '60000', 10) || 60000);
const rateLimitMax = Math.max(1, parseInt(process.env.RATE_LIMIT_MAX_REQUESTS || '60', 10) || 60);
app.use(
  rateLimit({
    windowMs: rateLimitWindowMs,
    max: rateLimitMax,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      success: false,
      message: 'Too many requests, please try again later'
    }
  })
);

app.use(express.json({ limit: '1mb' }));
app.use(requestLogger);

// Routes setup
app.use('/', sessionRoutes);
app.use('/', messageRoutes);
app.use('/', legacyRoutes);

// Error handling middleware
app.use(notFoundHandler);
app.use(errorHandler);

const PORT = process.env.PORT || 3000;

// Start server
const server = app.listen(PORT, async () => {
  console.log(`WhatsApp Multi-Session API Server running on port ${PORT}`);
  console.log('Server ready for session management');

  // Auto-restore sessions on startup
  try {
    const sessionsHistory = await DatabaseService.getSessionsHistory(1, 100);
    const activeSessions = sessionsHistory.data.filter(
      (session) => session.status === 'connected' || session.status === 'authenticated'
    );

    if (activeSessions.length > 0) {
      console.log(`Found ${activeSessions.length} previously active sessions, attempting to restore...`);

      for (const session of activeSessions) {
        try {
          console.log(`Restoring session: ${session.sessionId}`);
          await WhatsAppService.createConnection(session.sessionId);
        } catch (error) {
          console.error(`Failed to restore session ${session.sessionId}:`, error);
        }
      }
    }
  } catch (error) {
    console.error('Error during auto-restore:', error);
  }
});

// Graceful shutdown
const gracefulShutdown = async () => {
  console.log('Shutting down gracefully...');

  // Close all active WhatsApp sockets & reconnect timers
  WhatsAppService.closeAllSessions();

  server.close(async () => {
    console.log('HTTP server closed');

    try {
      await DatabaseService.disconnect();
      console.log('Database connection closed');
      process.exit(0);
    } catch (error) {
      console.error('Error during shutdown:', error);
      process.exit(1);
    }
  });

  // Force close after 10 seconds
  setTimeout(() => {
    console.error('Could not close connections in time, forcefully shutting down');
    process.exit(1);
  }, 10000);
};

process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);

process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
  gracefulShutdown();
});

process.on('uncaughtException', (error) => {
  console.error('Uncaught Exception:', error);
  gracefulShutdown();
});

export default app;
