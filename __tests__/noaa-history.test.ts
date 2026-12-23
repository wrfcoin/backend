import express from 'express';
import request from 'supertest';
import WeatherController from '../server/controllers/enhanced-weather-controller.js';
import NOAADataService from '../server/services/noaa-data-service.js';
// A real answer from www.ncei.noaa.gov/access/services/data/v1: Central Park, 4 July 2024.
import answer from './fixtures/noaa/daily-summaries-central-park-2024-07-04.json';

const query = { stations: 'USW00094728', startDate: '2024-07-04', endDate: '2024-07-04' };

function serviceAnswering(data: unknown) {
  const service = new (NOAADataService as any)();
  service.client.get = jest.fn(async () => ({ data }));
  return service;
}

describe('past NOAA weather', () => {
  it('reads the list of daily rows NOAA returns, in normal units', async () => {
    const service = serviceAnswering(answer);

    const history = await service.getHistoricalData(query);
    expect(history).toMatchObject({ count: 1, totalRecords: 1 });

    const [station] = service.transformToWRFCoinFormat(history);
    expect(station.measurements).toHaveLength(1);
    expect(station.measurements[0]).toMatchObject({
      timestamp: '2024-07-04T12:00:00Z',
      location: {
        stationId: 'USW00094728',
        stationName: 'NY CITY CENTRAL PARK, NY US',
        latitude: 40.77898,
        longitude: -73.96925,
        elevation: 42.7,
      },
    });
    expect(station.measurements[0].data).toEqual({
      temperatureMax: { value: 31.7, unit: 'celsius' },
      temperatureMin: { value: 21.1, unit: 'celsius' },
      precipitation: { value: 1, unit: 'millimeters' },
    });
  });

  it('asks for the daily records under the name this service uses', async () => {
    const service = serviceAnswering(answer);
    await service.getHistoricalData({ ...query, dataset: 'GHCND' });
    expect(service.client.get.mock.calls[0][1].params.dataset).toBe('daily-summaries');
  });

  it('sorts days, and leaves out a value the station did not report', async () => {
    const [row] = answer;
    const { TMAX: _missing, ...earlier } = { ...row, DATE: '2024-07-03', PRCP: '     ' };
    const history = await serviceAnswering([row, earlier]).getHistoricalData(query);

    expect(history.data[0].measurements.map((m: any) => m.date)).toEqual(['2024-07-03', '2024-07-04']);
    expect(history.data[0].measurements[0].data).toEqual({ TMIN: { value: 211 } });
  });

  it('returns no days for an empty list, and refuses any other shape', async () => {
    await expect(serviceAnswering([]).getHistoricalData(query)).resolves.toMatchObject({ count: 0 });
    await expect(serviceAnswering({ message: 'x' }).getHistoricalData(query)).rejects.toThrow('Unexpected answer');
  });

  it('says plainly that past weather by location is not available, without calling NOAA', async () => {
    const calls = jest.spyOn((NOAADataService as any).prototype, 'checkRateLimit');
    const controller = new (WeatherController as any)();
    const app = express().get('/historical/:location', (req, res) => controller.getHistoricalWeather(req, res));

    const res = await request(app).get(
      '/historical/40.8,-74.0?startDate=2024-07-04&endDate=2024-07-04'
    );

    expect(res.status).toBe(501);
    expect(res.body).toMatchObject({
      success: false,
      unavailable: true,
      reason: 'Past weather by location is not available yet',
    });
    // Every request to this NOAA service goes through the rate limiter.
    expect(calls).not.toHaveBeenCalled();
    calls.mockRestore();
  });
});
