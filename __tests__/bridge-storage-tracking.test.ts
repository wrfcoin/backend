import { beforeEach, describe, expect, it, jest } from '@jest/globals';

jest.mock('../server/utils/logger.js', () => ({
  crossChainLogger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('../utils/logger.js', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock(
  'drizzle-orm',
  () => ({
    sql: jest.fn(),
  }),
  { virtual: true }
);

jest.mock(
  'axios',
  () => ({
    __esModule: true,
    default: {
      create: jest.fn(),
    },
  }),
  { virtual: true }
);

const layerZeroBridge = require('../server/layer-zero/bridge.js');

describe('bridge tracking', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('tracks LayerZero messages and transfers instead of falling back to fabricated addresses', async () => {
    const message = await layerZeroBridge.sendMessage({
      sourceChainId: 1,
      destinationChainId: 9999,
      sender: '0xfeedbeef',
      receiver: 'wrf1receiver',
      payload: { route: 'nft-bridge' },
    });

    const transfer = await layerZeroBridge.transferTokens({
      sourceChainId: 1,
      destinationChainId: 9999,
      tokenType: 'ERC20',
      tokenAddress: '0x1234567890abcdef1234567890abcdef12345678',
      senderAddress: '0xfeedbeef',
      recipientAddress: 'wrf1receiver',
      amount: '10',
    });

    const messageStatus = await layerZeroBridge.getMessageStatus(message.messageId);
    const transferStatus = await layerZeroBridge.getTransferStatus(transfer.transferId);

    expect(messageStatus).toEqual(message);
    expect(transferStatus).toEqual(transfer);
    expect(messageStatus.sender).toBe('0xfeedbeef');
    expect(transferStatus.recipientAddress).toBe('wrf1receiver');
  });
});
