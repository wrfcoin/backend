// OpenTelemetry must be initialized before other imports for auto-instrumentation
import { initializeOTel } from './utils/otel-setup.js';
void initializeOTel().catch(() => {});

/**
 * Enhanced Weather Station Rewards System - TypeScript
 * Advanced achievement tracking and reward tiers for weather data collection
 */

import express, { Request, Response } from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
const { getSharedPgPool } = require('./utils/shared-pg-pool');
import { Registry, collectDefaultMetrics } from 'prom-client';
import { weatherLogger } from './utils/logger.js';
import {
  ApiResponse,
  ApiError,
  ApiResult,
} from '../shared/types/api-types.js';
import strictCorsConfig from './utils/strict-cors-config.js';

const { resolveAllowedOrigins } = strictCorsConfig;
const { createDatabaseSSLConfig } = require('./config/secure-ssl-config.js');
const { registerGracefulShutdown } = require('./utils/graceful-shutdown');
const { sendNotWired } = require('./utils/honest-gap');

interface UserAchievement {
  id: string;
  userId: string;
  achievementType: string;
  level: number;
  unlockedAt: Date;
  rewardClaimed: boolean;
  claimedAt?: Date;
}

interface WeatherStation {
  id: string;
  userId: string;
  name: string;
  location: {
    lat: number;
    lon: number;
    address: string;
  };
  totalSubmissions: number;
  qualityScore: number;
  lastSubmission: Date;
  isActive: boolean;
}

const app = express();
const PORT: number = parseInt(process.env.PORT || '8001', 10);
const probeState = { draining: false };
const prometheusRegistry = new Registry();
prometheusRegistry.setDefaultLabels({ app: 'wrfcoin-weather-earnings' });
collectDefaultMetrics({ register: prometheusRegistry, prefix: 'wrfcoin_backend_' });

// Database connection - uses secure SSL config with rejectUnauthorized: true
const pool = getSharedPgPool({
  connectionString: process.env.DATABASE_URL,
  ssl: createDatabaseSSLConfig(),
});

// CORS configuration
app.use(
  cors({
    origin: [
      'https://wrfcoin.replit.app',
      'https://78d83de6-3c2e-4513-8977-f64d83a9e3cb-00-33g6fqpn548lr.worf.replit.dev',
      ...(resolveAllowedOrigins({ developmentDefaults: ['http://localhost:5000', 'http://0.0.0.0:5000'] })),
    ],
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
  })
);

app.use(rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 200,
  message: { success: false, error: 'Too many requests, please try again later' },
  standardHeaders: true,
  legacyHeaders: false,
}));

app.use(express.json());

// Helper functions
function createApiResponse<T>(
  data: T,
  meta?: Record<string, any>
): ApiResponse<T> {
  return {
    success: true,
    data,
    timestamp: new Date().toISOString(),
    meta,
  };
}

function createApiError(
  code: string,
  message: string,
  details?: unknown
): ApiError {
  return {
    success: false,
    error: {
      code,
      message,
      details,
    },
    timestamp: new Date().toISOString(),
  };
}

// This service has no chain transaction behind a submission and pays no reward, so
// it takes none. The main API's /api/weather/submit is the one that stores readings.
app.post('/api/weather/submit', (_req: Request, res: Response) => {
  sendNotWired(res, {
    capability: 'weather_earnings.submit',
    message: 'This service does not take weather readings',
    see: '/api/weather/submit on the main API',
  });
});

// Get user achievements
app.get(
  '/api/achievements/:userId',
  async (
    req: Request<{ userId: string }>,
    res: Response<ApiResult<UserAchievement[]>>
  ) => {
    try {
      const { userId } = req.params;

      const query = `
      SELECT ua.*, ad.name, ad.description, ad.icon, ad.title
      FROM user_achievements ua
      JOIN achievement_definitions ad ON ua.achievement_type = ad.type AND ua.level = ad.level
      WHERE ua.user_id = $1
      ORDER BY ua.unlocked_at DESC
    `;

      const result = await pool.query(query, [userId]);
      res.json(createApiResponse(result.rows));
    } catch (error) {
      weatherLogger.error('Error fetching achievements', { error: error instanceof Error ? error.message : String(error) });
      res
        .status(500)
        .json(
          createApiError(
            'ACHIEVEMENTS_ERROR',
            'Failed to fetch user achievements',
            error
          )
        );
    }
  }
);

// Get weather station statistics
app.get(
  '/api/stations/:userId',
  async (
    req: Request<{ userId: string }>,
    res: Response<ApiResult<WeatherStation[]>>
  ) => {
    try {
      const { userId } = req.params;

      const query = `
      SELECT * FROM weather_stations 
      WHERE user_id = $1 
      ORDER BY last_submission DESC
    `;

      const result = await pool.query(query, [userId]);
      res.json(createApiResponse(result.rows));
    } catch (error) {
      weatherLogger.error('Error fetching stations', { error: error instanceof Error ? error.message : String(error) });
      res
        .status(500)
        .json(
          createApiError(
            'STATIONS_ERROR',
            'Failed to fetch weather stations',
            error
          )
        );
    }
  }
);

// Health check
app.get(
  '/health',
  (
    req: Request,
    res: Response<ApiResult<{ status: string; timestamp: string }>>
  ) => {
    if (probeState.draining) {
      res.status(503).json(
        createApiError('SERVICE_DRAINING', 'Service is shutting down')
      );
      return;
    }
    res.json(
      createApiResponse({
        status: 'healthy',
        timestamp: new Date().toISOString(),
      })
    );
  }
);

app.get('/metrics', async (_req: Request, res: Response): Promise<void> => {
  try {
    res.set('Content-Type', prometheusRegistry.contentType);
    res.end(await prometheusRegistry.metrics());
  } catch (error) {
    weatherLogger.error('Failed to render Prometheus metrics', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).send('Failed to render metrics');
  }
});

// Error handler
app.use((error: Error, req: Request, res: Response, next: Function) => {
  weatherLogger.error('Unhandled error', { error: error.message });
  res.status(500).json(
    createApiError('INTERNAL_SERVER_ERROR', 'An unexpected error occurred', {
      message: error.message,
      stack: process.env.NODE_ENV === 'development' ? error.stack : undefined,
    })
  );
});

// Start server
const server = app.listen(PORT, '0.0.0.0', () => {
  weatherLogger.info(`Enhanced Weather Rewards Server (TypeScript) running on port ${PORT}`);
  weatherLogger.info(`Health check: http://0.0.0.0:${PORT}/health`);
  weatherLogger.info('Achievement system: Type-safe weather data rewards');
});

registerGracefulShutdown({
  serviceName: 'enhanced-weather-rewards',
  server,
  logger: weatherLogger,
  state: probeState,
  cleanupFns: [
    {
      name: 'enhanced-weather-rewards-db-pool',
      handler: async () => {
        await pool.end();
      },
    },
  ],
});

export default app;
