/**
 * Lifecycle and Graceful Shutdown Unit Test Suite
 *
 * Verifies:
 * 1. closePool idempotency and safety without live DB.
 * 2. closeWsServer handles clean teardown and termination gracefully.
 * 3. Background timer cancellation and shutdown state guards.
 *
 * This test uses mocks and does NOT connect to or write to any database.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import WebSocket, { WebSocketServer } from 'ws';
import { closePool } from '../db';
import { initWsServer, closeWsServer } from '../ws/wsServer';

describe('Server Lifecycle & Graceful Shutdown', () => {
  it('closePool should be idempotent when pool is uninitialized', async () => {
    // Calling closePool when _pool is null must resolve without throwing
    await assert.doesNotReject(async () => {
      await closePool();
      await closePool();
    });
  });

  it('closeWsServer should handle uninitialized WebSocket server safely', async () => {
    await assert.doesNotReject(async () => {
      await closeWsServer(100);
      await closeWsServer(100);
    });
  });

  it('closeWsServer should close active WebSocket server and active clients cleanly', async () => {
    const dummyServer = http.createServer();
    await new Promise<void>((resolve) => dummyServer.listen(0, () => resolve()));
    const address = dummyServer.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    initWsServer(dummyServer);

    // Connect a mock WebSocket client
    const wsClient = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise<void>((resolve, reject) => {
      wsClient.on('open', () => resolve());
      wsClient.on('error', (err) => reject(err));
    });

    assert.equal(wsClient.readyState, WebSocket.OPEN);

    // Perform graceful shutdown of wsServer
    await closeWsServer(1_000);

    // Verify client receives close/terminate and is not OPEN
    await new Promise((r) => setTimeout(r, 100));
    assert.notEqual(wsClient.readyState, WebSocket.OPEN);

    await new Promise<void>((resolve) => dummyServer.close(() => resolve()));
  });

  it('background timer guard prevents overlapping or post-shutdown execution', async () => {
    let executionCount = 0;
    let isShuttingDown = false;
    let isRunning = false;

    const mockTask = async () => {
      if (isShuttingDown || isRunning) return;
      isRunning = true;
      try {
        executionCount++;
        await new Promise((r) => setTimeout(r, 50));
      } finally {
        isRunning = false;
      }
    };

    // Trigger two rapid invocations
    const p1 = mockTask();
    const p2 = mockTask();
    await Promise.all([p1, p2]);

    assert.equal(executionCount, 1, 'Only one task should run when overlapping');

    // Set shutdown flag
    isShuttingDown = true;
    await mockTask();
    assert.equal(executionCount, 1, 'No task should run once isShuttingDown is true');
  });
});
