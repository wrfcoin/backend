import {
  ForecastJobOrchestrator,
  ForecastJobsUnavailableError,
} from '../../server/services/forecast/forecast-job-orchestrator.js';
import { simulatedForecastRunner } from '../helpers/simulated-forecast-runner';

describe('ForecastJobOrchestrator', () => {
  const ENV = { WRF_CONTAINER_IMAGE: 'registry.example.com/wrf:1', WRF_WPS_CONTAINER_IMAGE: 'registry.example.com/wps:1' };
  const saved = Object.keys(ENV).map(name => [name, process.env[name]] as const);

  beforeEach(() => {
    jest.useFakeTimers();
    Object.assign(process.env, ENV);
  });

  afterEach(() => {
    jest.useRealTimers();
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it.each(Object.keys(ENV))('refuses a job, and queues nothing, while %s is unset', name => {
    delete process.env[name];
    const orchestrator = new ForecastJobOrchestrator({ adapters: simulatedForecastRunner });
    const job = {
      model: 'WRF',
      forecastHours: 12,
      resolutionKm: 9,
      domainBounds: { north: 45, south: 30, west: -120, east: -95 },
    };
    expect(() => orchestrator.submitJob(job)).toThrow(`${name} is not set`);
    expect(orchestrator.jobCount()).toBe(0);
    process.env[name] = 'registry.example.com/own:2';
    expect(Object.values(orchestrator.submitJob(job).orchestration)).toContain('registry.example.com/own:2');
  });

  it('refuses a job, and queues nothing, while no runner is connected', async () => {
    const orchestrator = new ForecastJobOrchestrator();
    const submit = () => orchestrator.submitJob({ model: 'WRF', forecastHours: 12 });

    expect(submit).toThrow(ForecastJobsUnavailableError);
    expect(submit).toThrow('no forecast runner is connected');
    await jest.runAllTimersAsync();
    expect(orchestrator.listJobs()).toEqual([]);
  });

  it('normalizes recipe payloads and completes lifecycle with CID output', async () => {
    const orchestrator = new ForecastJobOrchestrator({ adapters: simulatedForecastRunner });

    const created = orchestrator.submitJob({
      recipe: {
        model: 'WRF',
        forecastHours: 12,
        resolutionKm: 9,
        domainBounds: {
          north: 45,
          south: 30,
          west: -120,
          east: -95,
        },
      },
      datasets: ['gfs', 'terrain'],
      computeEnvironment: 'local-wrf',
      validation: 'standard',
    });

    expect(created.status).toBe('queued');
    expect(created.jobId).toMatch(/^forecast_job_/);

    await jest.runAllTimersAsync();

    const completed = orchestrator.getJob(created.jobId);
    expect(completed).not.toBeNull();
    expect(completed?.status).toBe('completed');
    expect(completed?.progress).toBe(100);
    expect(completed?.outputCid).toMatch(/^simulated-[a-f0-9]{64}$/);
    expect(completed?.history.map(item => item.status)).toEqual(
      expect.arrayContaining([
        'queued',
        'preparing_inputs',
        'running_wps',
        'running_wrf',
        'postprocessing',
        'completed',
      ])
    );
  });

  it('fails job when WRF execution throws', async () => {
    const orchestrator = new ForecastJobOrchestrator({
      adapters: {
        ...simulatedForecastRunner,
        runWrf: async () => {
          throw new Error('wrf container launch failed');
        },
      },
    });

    const created = orchestrator.submitJob({
      model: 'WRF',
      forecastHours: 6,
      resolutionKm: 10,
      domainBounds: { north: 40, south: 30, west: -110, east: -90 },
    });

    await jest.runAllTimersAsync();

    const failed = orchestrator.getJob(created.jobId);
    expect(failed?.status).toBe('failed');
    expect(failed?.error).toContain('wrf container launch failed');
  });

  it('rejects invalid domain bounds', () => {
    const orchestrator = new ForecastJobOrchestrator({ adapters: simulatedForecastRunner });

    expect(() =>
      orchestrator.submitJob({
        model: 'WRF',
        forecastHours: 6,
        resolutionKm: 10,
        domainBounds: {
          north: 20,
          south: 30,
          west: -120,
          east: -90,
        },
      })
    ).toThrow('domainBounds.north must be greater than domainBounds.south');
  });

  it('rejects out-of-range latitude/longitude', () => {
    const orchestrator = new ForecastJobOrchestrator({ adapters: simulatedForecastRunner });

    expect(() =>
      orchestrator.submitJob({
        model: 'WRF',
        forecastHours: 6,
        resolutionKm: 10,
        domainBounds: {
          north: 100,
          south: 30,
          west: -200,
          east: -90,
        },
      })
    ).toThrow('domainBounds latitude values must be between -90 and 90');
  });
});
