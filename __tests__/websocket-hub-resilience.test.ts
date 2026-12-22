/**
 * The realtime websocket hub keeps running whatever a client sends and however
 * early its connection is closed. The hub runs in a child
 * process (helpers/ws-hub-process.ts), so each case can assert that the process
 * survived and still serves a well-behaved client.
 */
import { spawn, type ChildProcess } from 'child_process';
import net from 'net';
import path from 'path';
import { WebSocket } from 'ws';

const ROOT = path.resolve(__dirname, '..');
const NOT_AN_OBJECT = 'Message must be a JSON object';
// Reserved bits set: every receiver must refuse this frame.
const INVALID_FRAME = Buffer.from([0xff, 0x80, 0, 0, 0, 0]);

type Msg = Record<string, any>;

let child: ChildProcess | undefined;
const sockets: Array<{ destroy?: () => void; terminate?: () => void }> = [];

async function startHub(env: Record<string, string> = {}): Promise<number> {
  const { WRFCOIN_OPERATOR_TOKEN: _ignored, ...inherited } = process.env;
  child = spawn(
    process.execPath,
    ['--import', 'tsx', '__tests__/helpers/ws-hub-process.ts'],
    {
      cwd: ROOT,
      env: {
        ...inherited,
        NODE_ENV: 'test',
        JWT_SECRET: 'hub-resilience-test-secret-0123456789',
        DISABLE_FILE_LOG_TRANSPORTS: 'true',
        OTEL_ENABLED: 'false',
        ...env,
      },
      stdio: ['ignore', 'pipe', 'ignore'],
    }
  );
  const proc = child;
  return new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('hub process did not start')), 30_000);
    let output = '';
    proc.stdout!.on('data', chunk => {
      output += chunk.toString();
      const match = output.match(/HUB_PORT=(\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
    proc.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`hub process exited during start with code ${code}`));
    });
  });
}

class Client {
  readonly ws: WebSocket;
  readonly inbox: Msg[] = [];
  readonly closed: Promise<number>;

  constructor(port: number) {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    this.ws.on('error', () => undefined);
    this.ws.on('message', raw => this.inbox.push(JSON.parse(raw.toString())));
    this.closed = new Promise(resolve => this.ws.on('close', code => resolve(code)));
    sockets.push(this.ws);
  }

  async next(match: (message: Msg) => boolean, what: string): Promise<Msg> {
    const deadline = Date.now() + 3_000;
    for (;;) {
      const index = this.inbox.findIndex(match);
      if (index !== -1) {
        return this.inbox.splice(index, 1)[0];
      }
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for ${what}: ${JSON.stringify(this.inbox)}`);
      }
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  }

  connected(): Promise<Msg> {
    return this.next(message => message.event === 'connected', 'connected');
  }

  subscribed(channel: string): Promise<Msg> {
    return this.next(
      message => message.event === 'subscribed' && message.payload?.channel === channel,
      `subscribed ${channel}`
    );
  }
}

/** Completes a websocket handshake on a raw socket, so any bytes can follow it. */
function rawUpgrade(port: number, headers: string[] = []): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(
        [
          'GET /ws HTTP/1.1',
          'Host: 127.0.0.1',
          'Upgrade: websocket',
          'Connection: Upgrade',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version: 13',
          ...headers,
          '',
          '',
        ].join('\r\n')
      );
    });
    sockets.push(socket);
    socket.on('error', () => undefined);
    socket.once('data', data => {
      if (data.toString().startsWith('HTTP/1.1 101')) {
        resolve(socket);
      } else {
        reject(new Error(`upgrade refused: ${data.toString().split('\r\n')[0]}`));
      }
    });
  });
}

/** A text frame header declaring this many payload bytes: the limit is checked on the header. */
function oversizedFrameHeader(declaredBytes: number): Buffer {
  const header = Buffer.alloc(14);
  header[0] = 0x81;
  header[1] = 0x80 | 127;
  header.writeBigUInt64BE(BigInt(declaredBytes), 2);
  return header;
}

/** The hub process is still running and serves a new client end to end. */
async function expectHubServes(port: number): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 500));
  expect(child?.exitCode).toBeNull();
  expect(child?.signalCode).toBeNull();
  const client = new Client(port);
  await client.connected();
  client.ws.send(JSON.stringify({ action: 'subscribe', channel: 'blocks' }));
  await client.subscribed('blocks');
}

describe('realtime websocket hub resilience', () => {
  afterEach(async () => {
    for (const socket of sockets.splice(0)) {
      socket.terminate?.();
      socket.destroy?.();
    }
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child!.once('exit', resolve));
      child.kill('SIGKILL');
      await exited;
    }
    child = undefined;
  });

  it('answers a JSON null message and keeps that connection and the process', async () => {
    const port = await startHub();
    const client = new Client(port);
    await client.connected();

    client.ws.send('null');
    const reply = await client.next(message => message.event === 'error', 'error reply');
    expect(reply.payload.message).toBe(NOT_AN_OBJECT);

    client.ws.send(JSON.stringify({ action: 'subscribe', channel: 'blocks' }));
    await client.subscribed('blocks');
    await expectHubServes(port);
  }, 45_000);

  it.each([['number', '1'], ['string', '"subscribe"'], ['boolean', 'true'], ['array', '[]']])(
    'refuses a JSON %s as not being an object',
    async (_kind, payload) => {
      const port = await startHub();
      const client = new Client(port);
      await client.connected();

      client.ws.send(payload);
      const reply = await client.next(message => message.event === 'error', 'error reply');
      expect(reply.payload.message).toBe(NOT_AN_OBJECT);
    },
    45_000
  );

  it('survives an invalid frame on a connection closed for its token', async () => {
    const port = await startHub();
    const socket = await rawUpgrade(port, ['Authorization: Bearer not-a-jwt']);

    socket.write(INVALID_FRAME);
    await expectHubServes(port);
  }, 45_000);

  it('survives an invalid frame on a connection closed by the connection limit', async () => {
    const port = await startHub({ WS_MAX_CONNECTIONS: '1' });
    const holder = new Client(port);
    await holder.connected();

    const socket = await rawUpgrade(port);
    socket.write(INVALID_FRAME);
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(child?.exitCode).toBeNull();
    expect(child?.signalCode).toBeNull();

    // The limit is still full, so the holder proves the process is serving.
    holder.ws.send(JSON.stringify({ action: 'subscribe', channel: 'blocks' }));
    await holder.subscribed('blocks');
  }, 45_000);

  it('survives an oversized frame on a connection closed for its token', async () => {
    const port = await startHub();
    const socket = await rawUpgrade(port, ['Authorization: Bearer not-a-jwt']);

    // Above any limit the hub could have, including the library default of 100 MiB.
    socket.write(oversizedFrameHeader(200 * 1024 * 1024));
    await expectHubServes(port);
  }, 45_000);

  it('closes only the socket that sends an oversized frame', async () => {
    const port = await startHub();
    const bystander = new Client(port);
    const sender = new Client(port);
    await Promise.all([bystander.connected(), sender.connected()]);

    // The largest message a client has a use for: a full subscription list.
    const channels = Array.from({ length: 10 }, (_, i) => `weather:${String(i).padStart(120, 'x')}`);
    sender.ws.send(JSON.stringify({ action: 'subscribe', channels }));
    await sender.subscribed(channels[9]);

    sender.ws.send('x'.repeat(32 * 1024));
    await expect(sender.closed).resolves.toBe(1009);

    expect(bystander.ws.readyState).toBe(WebSocket.OPEN);
    bystander.ws.send(JSON.stringify({ action: 'subscribe', channel: 'blocks' }));
    await bystander.subscribed('blocks');
    await expectHubServes(port);
  }, 45_000);

  it('stops answering a client over its message limit and keeps serving others', async () => {
    const port = await startHub({ WS_MAX_MESSAGES_PER_MINUTE: '3' });
    const busy = new Client(port);
    const bystander = new Client(port);
    await Promise.all([busy.connected(), bystander.connected()]);

    for (let i = 0; i < 3; i += 1) {
      busy.ws.send(JSON.stringify({ action: 'subscribe', channel: `weather:station-${i}` }));
      await busy.subscribed(`weather:station-${i}`);
    }
    for (let i = 0; i < 5; i += 1) {
      busy.ws.send(JSON.stringify({ action: 'subscribe', channel: 'blocks' }));
    }

    const notice = await busy.next(message => message.event === 'error', 'limit notice');
    expect(notice.payload.message).toBe('Message limit reached, try again in a minute');
    await expectHubServes(port);
    expect(busy.inbox).toEqual([]);
    expect(busy.ws.readyState).toBe(WebSocket.OPEN);

    bystander.ws.send(JSON.stringify({ action: 'subscribe', channel: 'blocks' }));
    await bystander.subscribed('blocks');
  }, 45_000);
});
