import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { requestOrbit } from '../protocol';

describe('Orbit local transport', () => {
  let server: Server;
  let controller: AbortController;
  let body: string;
  let status: number;
  let hits: number;

  beforeEach(async () => {
    controller = new AbortController();
    hits = 0;
    status = 200;
    body = JSON.stringify({ status: 'pending', sequence: 0, onlineUntil: null });
    server = createServer((_request, response) => {
      hits++;
      response.writeHead(status, { Location: '/redirect' }).end(body);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing loopback port');
    vi.stubEnv('ORBIT_DEVICES_PORT', String(address.port));
  });

  afterEach(async () => {
    controller.abort();
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
    vi.unstubAllEnvs();
  });

  it('accepts a pending claim but never forwards credentials through a redirect', async () => {
    const result = await requestOrbit('/claim', 'fixture', controller.signal, {});
    expect(result).toEqual({ status: 'pending', sequence: 0, onlineUntil: null });
    status = 307;
    await expect(requestOrbit('/claim', 'fixture', controller.signal, {})).rejects.toMatchObject({ status: 307 });
    expect(hits).toBe(2);
  });

  it('clamps small Windows clock differences without extending the lease or accepting future reports', async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      for (const offset of [-7, 0, 14, 16, 17, 1000]) {
        const onlineUntil = new Date(now + 15_000 + offset).toISOString();
        body = JSON.stringify({ status: 'online', sequence: 1, onlineUntil });
        const response = requestOrbit('/status', 'fixture', controller.signal);
        if (offset > 16) {
          await expect(response).rejects.toMatchObject({ status: 400 });
        } else {
          expect((await response).onlineUntil).toBe(now + 15_000 + Math.min(0, offset));
        }
      }
    } finally {
      clock.mockRestore();
    }
  });

  it('rejects oversized, malformed and impossible presence reports', async () => {
    for (body of [
      'x'.repeat(3000),
      '{',
      JSON.stringify({ status: 'online', sequence: 1, onlineUntil: null }),
      JSON.stringify({ status: 'online', sequence: 1, onlineUntil: new Date(Date.now() + 60_000) }),
      JSON.stringify({ status: 'pending', sequence: 1, onlineUntil: null }),
      JSON.stringify({ status: 'offline', sequence: 1.5, onlineUntil: null }),
    ]) {
      await expect(requestOrbit('/claim', 'fixture', controller.signal)).rejects.toMatchObject({ status: 400 });
    }
  });

  it('does not send a request on cancellation or invalid port configuration', async () => {
    controller.abort();
    await expect(requestOrbit('/claim', 'fixture', controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    vi.stubEnv('ORBIT_DEVICES_PORT', '8081/other');
    expect(() => requestOrbit('/claim', 'fixture', new AbortController().signal)).toThrow('星环设备服务请求失败');
    expect(hits).toBe(0);
  });
});
