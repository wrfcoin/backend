/**
 * The world forecast: NOAA's GFS model at the point nearest to a 0.1 degree square, 5 days in steps of 3 hours.
 *
 *   GET /api/weather/world/:square     square = latitude,longitude with one decimal each
 *
 * Reads only the files the world forecast job wrote (WORLD_FORECAST_DIR); a request never starts a download.
 * A position finer than 0.1 degree is refused. Off (404) unless WORLD_FORECAST_ENABLED=true.
 */
import express, { type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import tzLookup from '@photostructure/tz-lookup';
import { readWorldPoint } from '../../shared/forecast/world-forecast-file.js';
import { logger } from '../utils/logger.js';

const SQUARE_RE = /^(-?\d{1,2}\.\d),(-?\d{1,3}\.\d)$/;

/** The time zone of the place, such as "Europe/Madrid". Null on the open sea, where no clock is kept. */
export function timeZoneAt(latitude: number, longitude: number): string | null {
  try {
    const zone = tzLookup(latitude, longitude);
    return zone.startsWith('Etc/') ? null : zone;
  } catch { return null; }
}

const fail = (res: Response, status: number, code: string, message: string) => res.status(status).json({ success: false, error: { code, message } });

export function createWorldForecastRouter(deps: { now?: () => number; max?: number } = {}): express.Router {
  const router = express.Router();
  const limiter = rateLimit({
    windowMs: 15 * 60_000, max: deps.max ?? 200, standardHeaders: true, legacyHeaders: false,
    message: { success: false, error: { code: 'RATE_LIMITED', message: 'Too many requests, please try again later.' } },
  });
  router.get('/:square', limiter, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const dir = process.env.WORLD_FORECAST_DIR;
    if (process.env.WORLD_FORECAST_ENABLED !== 'true' || !dir) return fail(res, 404, 'WORLD_FORECAST_DISABLED', 'The world forecast is not offered here.');
    const m = SQUARE_RE.exec(req.params.square);
    const [latitude, longitude] = m ? [Number(m[1]), Number(m[2])] : [NaN, NaN];
    if (!(Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180)) return fail(res, 400, 'VALIDATION_ERROR', 'Give the place as latitude,longitude with one decimal each.');
    try {
      const answer = await readWorldPoint(dir, latitude, longitude, (deps.now ?? Date.now)());
      if (answer.state !== 'ok') {
        return answer.state === 'too_old'
          ? fail(res, 503, 'WORLD_FORECAST_TOO_OLD', 'The last world forecast is too old to show.')
          : fail(res, 503, 'WORLD_FORECAST_UNAVAILABLE', 'There is no world forecast right now.');
      }
      const { state: _state, ...forecast } = answer;
      return res.json({ source: 'NOAA GFS', credit: 'Forecast data: NOAA GFS', timeZone: timeZoneAt(latitude, longitude), ...forecast });
    } catch (error: any) {
      // Never the place: only what went wrong with the files.
      logger.error('The world forecast could not be read', { code: error?.code ?? 'unknown' });
      return fail(res, 503, 'WORLD_FORECAST_UNAVAILABLE', 'There is no world forecast right now.');
    }
  });
  return router;
}

export default createWorldForecastRouter();
