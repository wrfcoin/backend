import type { ComputeTask } from '../../server/services/forecast/compute-task-api-types.js';

/** Two made-up forecast tasks for tests. */
export function sampleComputeTasks(): ComputeTask[] {
  const nowIso = '2026-03-05T09:00:00.000Z';
  return [
    {
      id: 'task_forecast_us_central',
      kind: 'forecast.wrf',
      domain: { north: 45, south: 30, west: -105, east: -88, region: 'us-central' },
      forecastHours: 12,
      leaseSeconds: 600,
      requiredCapabilities: {
        gpu: false,
        minMemoryGb: 8,
        region: 'us-central',
      },
      status: 'available',
      createdAt: nowIso,
    },
    {
      id: 'task_forecast_us_west_gpu',
      kind: 'forecast.wrf.highres',
      domain: { north: 49, south: 31, west: -125, east: -110, region: 'us-west' },
      forecastHours: 24,
      leaseSeconds: 900,
      requiredCapabilities: {
        gpu: true,
        minMemoryGb: 16,
        region: 'us-west',
      },
      status: 'available',
      createdAt: nowIso,
    },
  ];
}
