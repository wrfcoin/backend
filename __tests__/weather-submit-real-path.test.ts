/**
 * What the main API does with a submitted reading, with the real payload reader and
 * the real store for repeated requests. Only the database write and the metric are
 * stand-ins. The enhanced API's submit route hands every reading to this function.
 */
const mockRecordMetric = jest.fn();
const mockPersist = jest.fn(async (_input: Record<string, unknown>) => ({ submissionId: 1 }));

jest.mock('../server/utils/metrics.js', () => ({ recordWeatherPayloadFormatMetric: mockRecordMetric }));
jest.mock('../server/services/weather-submission-persistence.js', () => ({
  persistWeatherSubmission: mockPersist,
}));

import { ingestWeatherPayload } from '../server/services/weather-ingestion-service.js';

const ROUTE = '/api/weather/submit';
const unique = (name: string) => `${name}-${Date.now()}`;

describe('a submitted reading, with the real payload reader and store', () => {
  beforeEach(() => jest.clearAllMocks());

  it('answers the same request key a second time with the first answer, and stores it once', async () => {
    const submit = () =>
      ingestWeatherPayload({
        route: ROUTE,
        payload: {
          schema_version: 'wrf.weather.observation.v1',
          station_id: stationId,
          observed_at_unix: 1_700_200_200,
          observation: { humidity: 55, temperature: 21.3 },
        },
        idempotencyKey: key,
      });
    const stationId = unique('station-repeat');
    const key = unique('key');

    const first = await submit();
    const second = await submit();

    expect(first.status).toBe(201);
    expect(first.body).not.toHaveProperty('replayed');
    expect(second.status).toBe(201);
    expect(second.body).toMatchObject({ replayed: true, id: (first.body as { id: string }).id });
    expect(mockPersist).toHaveBeenCalledTimes(1);
  });

  it('keeps a current-format reading as it is and reports no old names', async () => {
    const payload = {
      schema_version: 'wrf.weather.observation.v1',
      station_id: unique('station-current'),
      observed_at_unix: 1_700_200_101,
      observation: { humidity: 48.2 },
    };

    const result = await ingestWeatherPayload({ route: ROUTE, payload });

    expect(result.status).toBe(201);
    expect(result.body).toMatchObject({
      weatherData: { stationId: payload.station_id, humidity: 48.2, canonicalPayload: payload },
    });
    expect(mockRecordMetric).toHaveBeenCalledWith(ROUTE, undefined);
  });

  it('turns old field names into the current format and reports which ones came in', async () => {
    const stationId = unique('station-old-names');

    const result = await ingestWeatherPayload({
      route: ROUTE,
      payload: { stationId, timestamp: new Date().toISOString(), temp_c: 19.4 },
    });

    expect(result.status).toBe(201);
    expect(result.body).toMatchObject({
      weatherData: {
        stationId,
        temperature: 19.4,
        canonicalPayload: { schema_version: 'wrf.weather.observation.v1', station_id: stationId },
      },
    });
    expect(mockRecordMetric).toHaveBeenCalledWith(
      ROUTE,
      expect.objectContaining({
        event: 'legacy-format-detected',
        source: 'legacy-flat',
        legacyKeys: expect.arrayContaining(['stationId', 'temp_c']),
      })
    );
  });
});
