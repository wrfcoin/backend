/**
 * A pretend forecast runner for tests. It runs nothing, and its storage id says so.
 */
import { createHash } from 'crypto';
import type { ForecastExecutionAdapters } from '../../server/services/forecast/forecast-job-orchestrator.js';

export const simulatedForecastRunner: ForecastExecutionAdapters = {
  async fetchGfsData() {
    return { source: 'simulated', fetchedFiles: ['simulated.f000.grib2', 'simulated.f006.grib2'] };
  },
  async runWps() {
    return { metadataPath: '/simulated/wps.json' };
  },
  async runWrf(request) {
    return { netcdfFiles: [`simulated_${request.forecastHours}h.nc`] };
  },
  async storeArtifacts(request, wrf) {
    const digest = createHash('sha256').update(JSON.stringify([request, wrf])).digest('hex');
    return { outputCid: `simulated-${digest}`, netcdfFiles: wrf.netcdfFiles, storageProvider: 'simulated' };
  },
};
