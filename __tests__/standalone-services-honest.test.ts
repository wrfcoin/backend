/**
 * The two standalone services, loaded for real: governance_server.js and
 * enhanced_weather_rewards.ts. Both start listening when they are loaded, so that
 * and the process-level hooks are held back while the files load.
 */
import http from 'node:http';
import request from 'supertest';

/** Every use of the database by either service. */
const mockDbCalls: string[] = [];

jest.mock('../server/utils/shared-pg-pool', () => {
  const query = async (sql: string) => {
    mockDbCalls.push(sql);
    return { rows: [{ id: 'station-1', totalSubmissions: 0 }] };
  };
  return {
    getSharedPgPool: () => ({
      query,
      end: async () => undefined,
      connect: async () => ({ query, release: () => undefined }),
    }),
  };
});
jest.mock('../server/utils/database-reconnect', () => ({
  startDatabaseReconnect: () => ({ stop: () => undefined }),
}));
jest.mock('../server/utils/graceful-shutdown', () => ({ registerGracefulShutdown: () => undefined }));
jest.mock('../server/utils/otel-setup.js', () => ({ initializeOTel: async () => undefined }));

function load(file: string) {
  // Reading process.stdin opens it, so stand in for the whole thing.
  const stdin = Object.getOwnPropertyDescriptor(process, 'stdin')!;
  Object.defineProperty(process, 'stdin', { configurable: true, value: { resume: () => undefined } });
  const held = [
    jest.spyOn(http.Server.prototype, 'listen').mockImplementation(function (this: http.Server) {
      return this;
    } as any),
    jest.spyOn(global, 'setInterval').mockReturnValue(0 as any),
    jest.spyOn(global, 'setTimeout').mockReturnValue(0 as any),
    jest.spyOn(process, 'on').mockReturnValue(process),
  ];
  try {
    return require(file);
  } finally {
    held.forEach(spy => spy.mockRestore());
    Object.defineProperty(process, 'stdin', stdin);
  }
}

describe('standalone governance service', () => {
  let app: any;
  beforeAll(() => {
    app = load('../server/governance_server.js').app;
  });

  it('gives no voting power for any address', async () => {
    for (const address of [`0x${'1'.repeat(40)}`, `0x${'2'.repeat(40)}`]) {
      const res = await request(app).get('/api/governance/voting-power').query({ address });
      expect(res.status).toBe(501);
      expect(res.body).toMatchObject({
        success: false,
        unavailable: true,
        error: { capability: 'governance.voting_power' },
      });
      expect(JSON.stringify(res.body)).not.toMatch(/WRF|canPropose|votingWeight/);
    }
  });

  it('gives no sample proposals', async () => {
    const res = await request(app).get('/api/governance/computational-nft/proposals');
    expect(res.status).toBe(501);
    expect(res.body).toMatchObject({ success: false, unavailable: true });
    expect(res.body).not.toHaveProperty('data');
    expect(res.body).not.toHaveProperty('total');
  });
});

describe('standalone weather earnings service', () => {
  let app: any;
  beforeAll(() => {
    app = load('../server/enhanced_weather_rewards.ts').default;
  });

  it.each([
    ['a complete reading', { stationId: 'station-1', temperature_c: 12, humidity_percent: 50 }],
    ['an incomplete reading', { stationId: 'station-1' }],
    ['no body', undefined],
  ])('takes %s nowhere: no reward, no transaction, no database', async (_name, body) => {
    mockDbCalls.length = 0;
    const res = await request(app).post('/api/weather/submit').send(body);

    expect(res.status).toBe(501);
    expect(res.body).toMatchObject({
      success: false,
      unavailable: true,
      error: { capability: 'weather_earnings.submit' },
    });
    expect(JSON.stringify(res.body)).not.toMatch(/transactionHash|blockNumber|amount|0x/);
    expect(mockDbCalls).toEqual([]);
  });
});
