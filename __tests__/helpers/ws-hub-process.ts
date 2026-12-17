/**
 * Runs the realtime websocket hub alone in this process, on an ephemeral
 * loopback port, and prints the port. websocket-hub-resilience.test.ts spawns
 * it so that an exception thrown on a socket takes down this process and not
 * the jest worker. No process-level error handler is installed on purpose.
 */
import { createServer } from 'http';
import { initializeRealtimeWebSocketServer } from '../../server/websocket/index.js';

const server = createServer();
initializeRealtimeWebSocketServer(server);
server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('hub process did not bind a TCP port');
  }
  process.stdout.write(`HUB_PORT=${address.port}\n`);
});
