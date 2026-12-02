
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');

const { getEnvConfig } = require('./config/env');
const { connectDatabase } = require('./config/db');

const { apiRateLimiter } = require('./middlewares/rateLimiter');
const { sanitizeNoSql } = require('./middlewares/sanitize');
const {
  errorHandler,
  notFoundHandler,
} = require('./middlewares/errorHandler');

const apiRouter = require('./routes');

function createApp(options = {}) {
  const cfg = getEnvConfig();
  const app = express();

  app.set('trust proxy', 1);

  // Security headers
  app.use(
    helmet({
      frameguard: false,
      contentSecurityPolicy: false,
    })
  );

  // CORS
  app.use(
    cors({
      origin: (origin, cb) => {
        if (!origin) {
          return cb(null, true);
        }

        if (
          cfg.corsOrigins.includes(origin) ||
          !cfg.isProduction
        ) {
          return cb(null, true);
        }

        return cb(new Error('Origin not allowed by CORS'));
      },
      credentials: true,
    })
  );

  // Body parsers
  app.use(express.json({ limit: '1mb' }));
  app.use(
    express.urlencoded({
      extended: true,
      limit: '1mb',
    })
  );

  // Request sanitization
  app.use(sanitizeNoSql);

  // API rate limiter
  app.use('/api', apiRateLimiter);

  // Health check - does not require MongoDB
  app.get('/api/health', (_req, res) => {
    res.status(200).json({
      success: true,
      status: 'ok',
      service: 'AMANA MongoDB Backend',
    });
  });

  // API root
  app.get('/api', (_req, res) => {
    res.status(200).json({
      success: true,
      message: 'AMANA API is running',
      version: '1.0.0',
      health: '/api/health',
    });
  });

  // Connect to MongoDB before accessing API routes.
  // Skip only when explicitly requested by tests.
  if (!options.skipDatabase) {
    app.use('/api', async (_req, _res, next) => {
      try {
        await connectDatabase();
        next();
      } catch (error) {
        next(error);
      }
    });
  }

  // API routes
  app.use('/api', apiRouter);

  // Not found handler
  if (!options.skipNotFound) {
    app.use('/api', notFoundHandler);
  }

  // Global error handler
  app.use(errorHandler);

  return app;
}

// Create the Express application.
const app = createApp();

// Export the Express application directly for Vercel.
module.exports = app;

// Preserve compatibility with existing imports and tests.
module.exports.createApp = createApp;
